import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { qualifyStrategySuccessor, runStrategyValidation, verifyStrategyQualification } from "../src/strategy-campaign.ts";
import { initializeStrategy, readActiveStrategy } from "../src/strategy-release.ts";

const fixtures = fileURLToPath(new URL("../fixtures/strategy-campaign", import.meta.url));

test("matched validation requires an installed active strategy", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ta-campaign-test-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await assert.rejects(runStrategyValidation(project, { fixtures }), /active strategy/iu);
});

test("independent qualification checks the parent and rejects a changed evidence packet", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ta-campaign-seal-test-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", project]);
  const seed = await initializeStrategy(project);
  const proof = await qualifyStrategySuccessor(project, { fixtures });
  assert.equal(proof.status, "ready");
  const verified = await verifyStrategyQualification(project, proof.runDirectory, { fixtures });
  assert.equal(verified.expectedReleaseId, seed.releaseId);
  assert.deepEqual(verified.candidate, proof.candidate);

  await appendFile(join(proof.runDirectory, "media-jobs", "feedback.json"), "\n");
  await assert.rejects(verifyStrategyQualification(project, proof.runDirectory, { fixtures }), /evidence or fixtures have changed/iu);
  assert.equal((await readActiveStrategy(project))?.releaseId, seed.releaseId);
});
