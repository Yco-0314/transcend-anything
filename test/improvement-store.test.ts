import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import * as store from "../src/improvement-store.ts";
import { prepareSnapshot } from "../src/improvement-store-content.ts";

function git(workspace: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: workspace, encoding: "utf8" });
}

async function repository(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "ta-improvement-store-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  git(path, "init", "-q");
  return path;
}

test("multi-object writes compare every ref and are atomic on stale updates or verifies", async (t) => {
  const workspace = await repository(t);
  const a = await store.writeImprovementStore(workspace, "a", { step: 1 });
  const b = await store.writeImprovementStore(workspace, "b", { step: 1 });
  const updates = [{ objectId: "a", previous: a, state: { step: 2 } },
    { objectId: "b", previous: b, state: { step: 2 } }];
  const updated = await store.writeImprovementStores(workspace, updates);
  assert.deepEqual(await store.listImprovementObjects(workspace), ["a", "b"]);
  assert.deepEqual(await store.readImprovementStore(workspace, "a"), { id: updated.a, state: { step: 2 } });
  await assert.rejects(store.writeImprovementStores(workspace, [updates[0], { ...updates[1], previous: updated.b }]), /changed/);
  await assert.rejects(store.writeImprovementStores(workspace, [{ objectId: "new", state: {} }],
    [{ objectId: "a", previous: a }]), /changed/);
  assert.equal((await store.readImprovementStore(workspace, "b"))?.id, updated.b);
  assert.equal(await store.readImprovementStore(workspace, "new"), undefined);
  const third = await store.writeImprovementStores(workspace, [{ objectId: "new", state: {} }],
    [{ objectId: "a", previous: updated.a }]);
  assert.equal((await store.readImprovementStore(workspace, "new"))?.id, third.new);
});

function gitWithInput(workspace: string, input: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: workspace, input, encoding: "utf8" });
}

test("content-addressed snapshots retain large repeated values once across updates and bundle round trips", async (t) => {
  const workspace = await repository(t);
  const destination = await repository(t);
  const payload = { title: "source report", contents: "a".repeat(130 * 1024) };
  const runs = Array.from({ length: 40 }, (_, id) => ({ id, input: payload, baseline: { status: "returned", output: payload } }));
  let state = { runs, active: 0 };
  let id = await store.writeImprovementStore(workspace, "quality", state);
  for (let active = 1; active <= 4; active++) {
    state = { ...state, active, runs: [...state.runs, { ...runs[0], id: 40 + active }] };
    id = await store.writeImprovementStore(workspace, "quality", state, id);
  }
  const manifest = git(workspace, "cat-file", "blob", `${id}:state.json`);
  assert.ok(Buffer.byteLength(manifest) < 1024);
  const objects = git(workspace, "rev-list", "--objects", id).trim().split("\n").map((line) => line.split(" ")[0]);
  const blobs = gitWithInput(workspace, objects.join("\n") + "\n", "cat-file", "--batch-check=%(objecttype) %(objectsize)")
    .trim().split("\n").filter((line) => line.startsWith("blob ")).map((line) => Number(line.slice(5)));
  const storedBytes = blobs.reduce((sum, size) => sum + size, 0);
  t.diagnostic(`${Buffer.byteLength(JSON.stringify(state))} logical bytes, ${storedBytes} unique blob bytes across five snapshots`);
  assert.equal(blobs.filter((size) => size > 128 * 1024).length, 1);
  assert.ok(storedBytes < 200 * 1024, "hundreds of references reuse one payload blob");
  assert.deepEqual((await store.readImprovementStore(workspace, "quality"))?.state, state);
  const bundle = await store.exportImprovementStore(workspace, "quality", join(workspace, "quality.bundle"));
  await store.importImprovementStore(destination, "quality", bundle.path, bundle.sha256, (value) => assert.deepEqual(value, state));
  assert.deepEqual(await store.readImprovementStore(destination, "quality"), { id, state });
});

test("legacy snapshots remain readable and a mixed-history bundle imports", async (t) => {
  const workspace = await repository(t);
  const destination = await repository(t);
  const originalDestination = await repository(t);
  const prior = { schemaVersion: 1, entries: ["older"] };
  const blob = gitWithInput(workspace, store.encodeImprovement(prior), "hash-object", "-w", "--stdin").trim();
  const tree = gitWithInput(workspace, `100644 blob ${blob}\tstate.json\n`, "mktree").trim();
  const previous = git(workspace, "-c", "user.name=Legacy", "-c", "user.email=legacy@example.test", "commit-tree", tree, "-m", "v1").trim();
  git(workspace, "update-ref", "refs/ta/improvement/legacy", previous);
  assert.deepEqual(await store.readImprovementStore(workspace, "legacy"), { id: previous, state: prior });
  const originalBundle = await store.exportImprovementStore(workspace, "legacy", join(workspace, "v1.bundle"));
  await store.importImprovementStore(originalDestination, "legacy", originalBundle.path, originalBundle.sha256,
    (value) => assert.deepEqual(value, prior));
  assert.deepEqual(await store.readImprovementStore(originalDestination, "legacy"), { id: previous, state: prior });
  const state = { schemaVersion: 1, entries: ["older", "newer"] };
  const id = await store.writeImprovementStore(workspace, "legacy", state, previous);
  assert.equal(git(workspace, "rev-parse", `${id}^`).trim(), previous);
  const bundle = await store.exportImprovementStore(workspace, "legacy", join(workspace, "legacy.bundle"));
  await store.importImprovementStore(destination, "legacy", bundle.path, bundle.sha256, (value) => assert.deepEqual(value, state));
  assert.deepEqual(await store.readImprovementStore(destination, "legacy"), { id, state });
});

test("mutating a reused input changes its content address while old snapshots stay independent", async (t) => {
  const workspace = await repository(t);
  const input = { value: "first".repeat(1024) };
  const state = { runs: [{ input }, { input }] };
  const before = await store.writeImprovementStore(workspace, "inputs", state);
  input.value = "other".repeat(1024);
  const after = await store.writeImprovementStore(workspace, "inputs", state, before);
  const original = await store.readImprovementStoreState(workspace, before);
  assert.deepEqual(original, { runs: [{ input: { value: "first".repeat(1024) } }, { input: { value: "first".repeat(1024) } }] });
  const current = await store.readImprovementStoreState(workspace, after) as typeof state;
  assert.deepEqual(current, state);
  current.runs[0].input.value = "changed";
  assert.equal(current.runs[1].input.value, "other".repeat(1024));
});

test("a bundle with a substituted content blob is rejected before activating the ref", async (t) => {
  const workspace = await repository(t);
  const destination = await repository(t);
  const input = { value: "a".repeat(2048) };
  const runs = Array.from({ length: 17 }, () => ({ input }));
  const valid = await store.writeImprovementStore(workspace, "tamper", { runs });
  const paths = git(workspace, "ls-tree", "-r", "--name-only", valid).trim().split("\n")
    .filter((path) => path.includes("/payloads/"));
  assert.equal(paths.length, 2);
  const payload = git(workspace, "cat-file", "blob", valid + ":" + paths[1]);
  const alteredBlob = gitWithInput(workspace, payload.replace("aa", "bb"), "hash-object", "-w", "--stdin").trim();
  git(workspace, "read-tree", valid);
  git(workspace, "update-index", "--cacheinfo", "100644", alteredBlob, paths[1]);
  const tree = git(workspace, "write-tree").trim();
  const tampered = git(workspace, "-c", "user.name=Test", "-c", "user.email=test@example.test",
    "commit-tree", tree, "-p", valid, "-m", "substitute content").trim();
  git(workspace, "update-ref", "refs/ta/improvement/tamper", tampered, valid);
  await assert.rejects(store.readImprovementStore(workspace, "tamper"), /invalid improvement ledger content/i);
  const bundle = await store.exportImprovementStore(workspace, "tamper", join(workspace, "tamper.bundle"));
  await assert.rejects(store.importImprovementStore(destination, "tamper", bundle.path, bundle.sha256, () => assert.fail("validated tampered state")),
    /invalid improvement ledger content/i);
  assert.equal(await store.readImprovementStore(destination, "tamper"), undefined);
  assert.equal(git(destination, "for-each-ref", "--format=%(refname)", "refs/ta/improvement-incoming/"), "");
});

test("large snapshot reads and existence probes buffer Git batch output", async (t) => {
  const workspace = await repository(t);
  const trace = join(workspace, "trace.jsonl");
  const storeUrl = new URL("../src/improvement-store.ts", import.meta.url).href;
  // Trace Git itself so the regression observes the effective subprocess arguments.
  const operation = [
    'const store = await import(process.argv[1]);',
    'const workspace = process.argv[2];',
    'const input = Array.from({ length: 48 }, (_, index) => ({ index, payload: "a".repeat(1024) }));',
    'await store.writeImprovementStore(workspace, "batch", { input });',
    'await store.readImprovementStore(workspace, "batch");',
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "-e", operation, storeUrl, workspace], {
    env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  const reads = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .filter(({ event, argv }) => event === "start" && argv.includes("cat-file") && argv.some((arg) => arg.startsWith("--batch")));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(({ argv }) => argv.includes("--buffer")));
});

test("the optimized serializer retains exact packed snapshot identities", () => {
  const input = { unicode: "𠮷".repeat(260), escaped: "\0".repeat(171) };
  const state = { count: Infinity, zero: -0, label: "preserve", runs: [{ input, output: input }, { input, output: false }] };
  // These are the identities produced by the accepted 0.3.0 package.
  assert.equal(prepareSnapshot(state, "sha1").tree, "9952717c95dccab650e2a438b84894b90ac53e27");
  assert.equal(prepareSnapshot(state, "sha256").tree, "1f5e253373fa9577a3b1e6521748ed9f744def92a714bb35e5e32a5ed61b41cf");
});
