import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { analyzeReleased, promoteRelease, releaseStatus, rollbackRelease } from "../src/release.ts";

async function temporaryDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ta-release-state-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("default analysis can use the checkout before any release exists", async (t) => {
  const directory = await temporaryDirectory(t);
  assert.equal((await releaseStatus(directory)).status, "checkout");
  assert.equal(await analyzeReleased(directory, directory), undefined);
  await assert.rejects(rollbackRelease(directory), /no active release/i);

  execFileSync("git", ["init", "--quiet"], { cwd: directory });
  assert.equal((await releaseStatus(directory)).status, "checkout");
  assert.equal(await analyzeReleased(directory, directory), undefined);
});

test("an unreadable active release fails closed and never affects a nested non-project", async (t) => {
  const directory = await temporaryDirectory(t);
  const git = (args: string[], input?: string) => execFileSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    input,
  }).trim();
  git(["init", "--quiet"]);
  const blob = git(["hash-object", "-w", "--stdin"], "{}");
  git(["update-ref", "refs/ta/active", blob]);
  await assert.rejects(releaseStatus(directory), /Invalid release snapshot/);
  await assert.rejects(analyzeReleased(directory, directory), /Invalid release snapshot/);
  assert.equal(git(["rev-parse", "refs/ta/active"]), blob);

  const nested = join(directory, "nested");
  await mkdir(nested);
  assert.equal((await releaseStatus(nested)).status, "checkout");
});

test("a legacy snapshot remains inspectable and requires explicit requalification before analysis", async (t) => {
  const directory = await temporaryDirectory(t);
  const git = (args: string[], input?: string) => execFileSync("git", args, {
    cwd: directory, encoding: "utf8", input,
  }).trim();
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const policy = { namedReexports: false };
  const projector = "export function projectObservations() {}\n";
  git(["init", "--quiet"]);
  const id = git(["hash-object", "-w", "--stdin"], JSON.stringify({
    version: 1, policy, policySha256: sha256(JSON.stringify(policy, null, 2) + "\n"),
    projector, projectorSha256: sha256(projector), provenance: { kind: "checkout" }, previous: null,
  }));
  git(["update-ref", "refs/ta/active", id]);
  const status = await releaseStatus(directory);
  assert.equal(status.status, "active");
  assert.equal(status.runtimeStatus, "legacy");
  await assert.rejects(analyzeReleased(directory, join(directory, "absent-fixture")), /legacy release.*requalify/i);
  assert.equal(git(["rev-parse", "refs/ta/active"]), id);
});

test("runtime drift blocks analysis and rollback requires the previous runtime", async (t) => {
  const directory = await temporaryDirectory(t);
  const installed = join(directory, "installed");
  const workspace = join(directory, "workspace");
  const fixture = join(directory, "fixture");
  await Promise.all([mkdir(installed), mkdir(workspace), mkdir(fixture)]);
  await cp(new URL("../src/", import.meta.url), join(installed, "src"), { recursive: true });
  const observerModule = join(installed, "src", "analyze.ts");
  const observerSource = await readFile(observerModule, "utf8");
  await Promise.all([
    writeFile(join(installed, "package.json"), '{"type":"module"}'),
    writeFile(join(fixture, "entry.js"), "export const name = 'report';\n"),
  ]);
  const run = (name: string, ...args: string[]) => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import * as runtime from './src/release-runtime.ts';
    import * as release from './src/release.ts';
    const [name, ...args] = process.argv.slice(1);
    console.log(JSON.stringify(await { ...runtime, ...release }[name](...args)));
  `, name, ...args], { cwd: installed, encoding: "utf8", timeout: 15_000 });
  const output = (name: string, ...args: string[]) => {
    const result = run(name, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const git = (args: string[], input?: string) => execFileSync("git", args, {
    cwd: workspace, encoding: "utf8", input,
  }).trim();
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const store = (value: object) => git(["hash-object", "-w", "--stdin"], encode(value));
  const policy = { namedReexports: false };
  const projector = "export function projectObservations() { return { edges: [], unknowns: [] }; }\n";
  const projectorSha256 = sha256(projector);
  const runtimeA = output("readReleaseRuntime");
  const checkout = {
    version: 2, runtime: runtimeA, runtimeSha256: sha256(JSON.stringify(runtimeA)),
    policy, policySha256: sha256(encode(policy)), projector, projectorSha256,
    provenance: { kind: "checkout" }, previous: null,
  };
  git(["init", "--quiet"]);
  const checkoutId = store(checkout);

  await writeFile(observerModule, observerSource + "\n// Independent observer changed.\n");
  const runtimeB = output("readReleaseRuntime");
  assert.equal(runtimeA.observer, runtimeB.observer);
  assert.notEqual(runtimeA.taSha256, runtimeB.taSha256);
  const code = { baselineCommit: "a".repeat(40), candidateCommit: "b".repeat(40),
    baselineSourceSha256: "c".repeat(64), candidateSourceSha256: projectorSha256 };
  const approval = encode({ status: "ready", code, policySha256: checkout.policySha256,
    trialDirectory: workspace, benchmarkDirectories: [workspace] });
  const promotedId = store({
    ...checkout, runtime: runtimeB, runtimeSha256: sha256(JSON.stringify(runtimeB)),
    provenance: {
      kind: "promotion", decisionDirectory: workspace, decisionSha256: sha256(approval), code,
    },
    previous: { releaseId: checkoutId, snapshot: checkout },
  });
  git(["update-ref", "refs/ta/active", promotedId]);
  assert.equal(output("releaseStatus", workspace).runtimeStatus, "compatible");
  assert.deepEqual(output("analyzeReleased", workspace, fixture).edges, []);
  const refusedRollback = run("rollbackRelease", workspace);
  assert.notEqual(refusedRollback.status, 0);
  assert.match(refusedRollback.stderr, /runtime.*does not match/i);
  assert.equal(git(["rev-parse", "refs/ta/active"]), promotedId);

  const extractor = join(installed, "src", "analyze.ts");
  const extractorSource = await readFile(extractor, "utf8");
  await writeFile(extractor, `${extractorSource}\n// Changed extractor bytes.\n`);
  assert.equal(output("releaseStatus", workspace).runtimeStatus, "mismatch");
  const refusedAnalysis = run("analyzeReleased", workspace, fixture);
  assert.notEqual(refusedAnalysis.status, 0);
  assert.match(refusedAnalysis.stderr, /runtime.*does not match/i);
  await writeFile(join(workspace, "decision.json"), approval + " ");
  const refusedRequalification = run("requalifyRelease", workspace);
  assert.notEqual(refusedRequalification.status, 0);
  assert.match(refusedRequalification.stderr, /archived decision has changed/i);
  assert.equal(git(["rev-parse", "refs/ta/active"]), promotedId);

  await writeFile(observerModule, observerSource);
  assert.equal(output("releaseStatus", workspace).runtimeStatus, "mismatch");
  const refLock = join(workspace, ".git", "refs", "ta", "active.lock");
  await writeFile(refLock, "");
  const locked = run("rollbackRelease", workspace);
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /could not update the active release/i);
  assert.equal(git(["rev-parse", "refs/ta/active"]), promotedId);
  await rm(refLock);
  assert.equal(output("rollbackRelease", workspace).releaseId, checkoutId);
  assert.equal(output("releaseStatus", workspace).runtimeStatus, "compatible");
  assert.deepEqual(output("analyzeReleased", workspace, fixture).edges, []);
});

test("a later code promotion cannot change the active release policy", async (t) => {
  const directory = await temporaryDirectory(t);
  const git = (args: string[], input?: string) => execFileSync("git", args, {
    cwd: directory, encoding: "utf8", input,
  }).trim();
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const approvedPolicy = { namedReexports: true };
  const checkoutPolicy = { namedReexports: false };
  const projector = "export function projectObservations() {}\n";
  const baselineCommit = "a".repeat(40);
  const currentCommit = "b".repeat(40);
  const projectorSha256 = sha256(projector);
  const checkout = {
    version: 1, policy: checkoutPolicy, policySha256: sha256(encode(checkoutPolicy)),
    projector, projectorSha256, provenance: { kind: "checkout" }, previous: null,
  };
  git(["init", "--quiet"]);
  const checkoutId = git(["hash-object", "-w", "--stdin"], encode(checkout));
  const releaseId = git(["hash-object", "-w", "--stdin"], encode({
    ...checkout, policy: approvedPolicy, policySha256: sha256(encode(approvedPolicy)),
    provenance: {
      kind: "promotion", decisionDirectory: directory,
      code: { baselineCommit, candidateCommit: currentCommit,
        baselineSourceSha256: "c".repeat(64), candidateSourceSha256: projectorSha256 },
    },
    previous: { releaseId: checkoutId, snapshot: checkout },
  }));
  git(["update-ref", "refs/ta/active", releaseId]);
  await writeFile(join(directory, "decision.json"), encode({
    status: "ready", trialDirectory: directory, benchmarkDirectories: [directory],
    policySha256: sha256(encode(checkoutPolicy)),
    code: { baselineCommit: currentCommit, candidateCommit: "d".repeat(40),
      baselineSourceSha256: projectorSha256, candidateSourceSha256: "e".repeat(64) },
  }));
  await assert.rejects(promoteRelease(directory, directory), /policy does not match the active release/i);
  assert.equal(git(["rev-parse", "refs/ta/active"]), releaseId);
});
