import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
// Produced by the installed 0.1.0 tarball. A dictionary deduplicates exact JSON files
// shared by multiple archives. Its compact field records the original serialization.
const fixturePath = new URL("./fixtures/probe-policy-v1.json.gz", import.meta.url);
const frozen = JSON.parse(gunzipSync(await readFile(fixturePath)).toString("utf8"));
assert.equal(frozen.sourcePackageSha256, "a699e59af5ff3cda925a31314eaa46dfdd3f7ac7ef55b9acb5e48f832724e11c");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ta-policy-v1-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, entry] of Object.entries(frozen.archives) as [string, { receiptSha256: string; files: Record<string,string> }][]) {
    const directory = join(root, name);
    await mkdir(directory);
    for (const [file, key] of Object.entries(entry.files)) {
      const raw = JSON.stringify(frozen.objects[key], null, frozen.compact.includes(key) ? undefined : 2) + "\n";
      await writeFile(join(directory, file), raw);
    }
    assert.equal(sha(await readFile(join(directory, "receipt.json"))), entry.receiptSha256);
  }
  const args = (name: string) => [join(root, name), frozen.archives[name].receiptSha256];
  function call(...command: string[]) {
    const r = spawnSync(process.execPath, [cli, "--workspace", root, ...command], { encoding:"utf8", timeout:30_000 });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  }
  async function save(name: string, value: unknown) {
    const path = join(root, name + ".json");
    await writeFile(path, JSON.stringify(value, null, 2) + "\n");
    return path;
  }
  return { root, args, call, save };
}

test("old policy proofs retain their exact receipts even where the current solver proves more", async t => {
  const { root, args, call } = await workspace(t);
  const policy = call("probe-policy-replay", ...args("policy"));
  assert.equal(policy.receiptSha256, frozen.archives.policy.receiptSha256);
  assert.equal(policy.report.worstCost, 2);
  const limited = call("probe-policy-replay", ...args("thirteen"));
  assert.equal(limited.receiptSha256, frozen.archives.thirteen.receiptSha256);
  assert.equal(limited.report.status, "unproven");
  assert.equal(limited.report.reason, "class-limit");
  const fresh = call("probe-policy", join(root, "thirteen", "catalog.json"));
  assert.equal(fresh.report.status, "proven");
  assert.equal(fresh.report.worstCost, 1);
  assert.notEqual(fresh.receiptSha256, limited.receiptSha256);
});

test("old guaranteed plans keep the original computation while observing, auditing and learning", async t => {
  const { root, args, call, save } = await workspace(t);
  for (const name of ["start", "middle", "end", "audit", "learn", "next"]) {
    assert.equal(call("probe-replay", ...args(name)).receiptSha256, frozen.archives[name].receiptSha256, name);
  }
  const { alternate, "next-end": nextEnd, "next-learn": nextLearn } = frozen.continuation;
  const answers = JSON.parse(await readFile(join(root, "end", "answers.json"), "utf8"));
  const first = call("probe-observe", ...args("start"), await save("answer-1", JSON.parse(answers[0])));
  assert.equal(first.receiptSha256, frozen.archives.middle.receiptSha256);
  const final = call("probe-observe", first.runDirectory, first.receiptSha256, await save("answer-2", JSON.parse(answers[1])));
  assert.equal(final.receiptSha256, frozen.archives.end.receiptSha256);
  const fork = call("probe-observe", ...args("middle"), await save("other-answer", alternate.answer));
  assert.equal(fork.receiptSha256, alternate.sha256);
  assert.deepEqual(fork.report.candidates, ["C"]);
  const audit = call("probe-audit", ...args("end"), join(root,"audit","checks.json"), join(root,"audit","references.json"));
  assert.equal(audit.receiptSha256, frozen.archives.audit.receiptSha256);
  const learned = call("probe-learn", ...args("audit"), join(root,"learn","confirmation.json"));
  assert.equal(learned.receiptSha256, frozen.archives.learn.receiptSha256);
  assert.deepEqual(await readFile(join(learned.runDirectory,"history.json")), await readFile(join(root,"learn","history.json")));
  const second = call("probe-observe", ...args("next"), await save("later-answer", nextEnd.answer));
  assert.equal(second.receiptSha256, nextEnd.sha256);
  const added = call("probe-learn", second.runDirectory, second.receiptSha256, await save("later-confirmation",nextLearn.confirmation));
  assert.equal(added.receiptSha256, nextLearn.sha256);
  assert.equal(added.report.cases, 2);
  const reused = call("probe-plan", join(root,"start","catalog.json"),
    await save("future-task",{schemaVersion:1,caseId:"third",strategy:"guaranteed",budget:2}),
    "--history", join(added.runDirectory,"history.json"));
  assert.equal(reused.report.historicalCases, 2);
  assert.equal(reused.report.next.probe, "is-b");
});
