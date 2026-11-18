import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createStrategy, initializeStrategy, promoteStrategy, readActiveStrategy, restoreStrategy, rollbackStrategy } from "../src/strategy-release.ts";

async function workspace(t: TestContext) {
  const project = await mkdtemp(join(tmpdir(), "ta-strategy-release-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", project]);
  return project;
}

type Release = Awaited<ReturnType<typeof initializeStrategy>>;
type Strategy = ReturnType<typeof createStrategy>;

function decision(parent: Release, candidate: Strategy) {
  return Buffer.from(JSON.stringify({
    kind: "strategy-qualification", schemaVersion: 1, status: "ready",
    parentReleaseId: parent.releaseId, parentStrategySha256: parent.strategy.sha256,
    candidateStrategySha256: candidate.sha256, evidenceSha256: "a".repeat(64),
  }) + "\n");
}

test("a qualified candidate becomes the active strategy with its exact parent and receipt digest", async (t) => {
  const project = await workspace(t);
  assert.equal(await readActiveStrategy(project), undefined);
  const seed = await initializeStrategy(project);
  assert.equal(seed.strategy.order, "reported-first");
  const candidate = createStrategy("source-first");
  const receipt = decision(seed, candidate);
  const accepted = await promoteStrategy(project, { expectedReleaseId: seed.releaseId, candidate, receipt });
  assert.deepEqual(await readActiveStrategy(project), accepted);
  assert.equal(accepted.parentReleaseId, seed.releaseId);
  assert.equal(accepted.decisionSha256, createHash("sha256").update(receipt).digest("hex"));
  assert.deepEqual(accepted.strategy, candidate);
});

test("a cold process loads the promoted strategy and rollback retains an exact restorable release after Git GC", async (t) => {
  const project = await workspace(t);
  const seed = await initializeStrategy(project);
  const candidate = createStrategy("source-first");
  const accepted = await promoteStrategy(project, { expectedReleaseId: seed.releaseId, candidate, receipt: decision(seed, candidate) });
  const script = `import { readActiveStrategy } from ${JSON.stringify(new URL("../src/strategy-release.ts", import.meta.url).href)};
    console.log(JSON.stringify(await readActiveStrategy(process.argv[1])));`;
  const cold = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, project], { encoding: "utf8" }));
  assert.deepEqual(cold(), accepted);
  assert.deepEqual(await rollbackStrategy(project, accepted.releaseId), seed);
  assert.deepEqual(cold(), seed);
  for (const args of [["reflog", "expire", "--expire=now", "--all"], ["gc", "--quiet", "--prune=now"]]) {
    execFileSync("git", args, { cwd: project });
  }
  assert.deepEqual(await restoreStrategy(project, seed.releaseId, accepted.releaseId), accepted);
  assert.deepEqual(cold(), accepted);
});

test("a bad receipt, missing release, or Git lock does not move the active strategy", async (t) => {
  const project = await workspace(t);
  const seed = await initializeStrategy(project);
  const candidate = createStrategy("source-first");
  const input = { expectedReleaseId: seed.releaseId, candidate, receipt: decision(seed, candidate) };
  for (const receipt of [
    Buffer.from(input.receipt.toString().replace('"ready"', '"blocked"')),
    Buffer.from(input.receipt.toString().replace(candidate.sha256, "1".repeat(64))),
  ]) await assert.rejects(promoteStrategy(project, { ...input, receipt }), /ready strategy qualification receipt/);
  await assert.rejects(restoreStrategy(project, seed.releaseId, "2".repeat(seed.releaseId.length)), /No retained strategy release exists/);

  const lock = join(project, ".git", "refs", "ta", "strategy.lock");
  await writeFile(lock, "", { flag: "wx" });
  try {
    await assert.rejects(promoteStrategy(project, input), /Could not update the active strategy/);
    assert.deepEqual(await readActiveStrategy(project), seed);
    assert.equal(execFileSync("git", ["for-each-ref", "--format=%(objectname)", "refs/ta/strategy-history"],
      { cwd: project, encoding: "utf8" }).trim(), seed.releaseId);
  } finally {
    await rm(lock);
  }
  assert.equal((await promoteStrategy(project, input)).strategy.order, "source-first");
});

test("a broken or lost strategy ref fails closed after initialization", async (t) => {
  const project = await workspace(t);
  const initial = await initializeStrategy(project);
  const ref = join(project, ".git", "refs", "ta", "strategy");
  for (const contents of ["unexpected ref contents\n", "2".repeat(initial.releaseId.length) + "\n", "ref: refs/ta/lost\n"]) {
    await writeFile(ref, contents);
    await assert.rejects(readActiveStrategy(project), /Invalid active strategy reference/);
  }

  await rm(ref);
  await assert.rejects(readActiveStrategy(project), /Active strategy reference is missing/);
  await writeFile(ref, initial.releaseId + "\n");
  assert.deepEqual(await readActiveStrategy(project), initial);
});

test("competing promotions from the same parent publish at most one candidate", async (t) => {
  const project = await workspace(t);
  const seed = await initializeStrategy(project);
  const candidates = [createStrategy("source-first"), createStrategy("failure-source-first")];
  const outcomes = await Promise.allSettled(candidates.map((candidate) =>
    promoteStrategy(project, { expectedReleaseId: seed.releaseId, candidate, receipt: decision(seed, candidate) }),
  ));
  const accepted = outcomes.filter((result) => result.status === "fulfilled");
  assert.equal(accepted.length, 1);
  assert.deepEqual(await readActiveStrategy(project), accepted[0].value);
  assert.match(String(outcomes.find((result) => result.status === "rejected")?.reason), /stale|Could not update the active strategy/);
});
