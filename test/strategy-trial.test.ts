import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runStrategyTrial } from "../src/strategy-trial.ts";

test("the accepted evidence-selection strategy proposes its successor on a fresh task family", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ta-strategy-test-"));
  t.after(() => rm(project, { recursive: true, force: true }));

  const report = await runStrategyTrial(project);
  const [first, second] = report.rounds;
  assert.equal(report.mode, "fixture");
  assert.deepEqual(report.rounds.map(({ arms }) => [arms.incumbent.status, arms.candidate.status]), [
    ["rejected", "passed"], ["rejected", "passed"],
  ]);
  assert.notEqual(first.family, second.family);
  assert.equal(second.incumbent.sha256, first.candidate.sha256);
  assert.equal(second.proposal.parentSha256, first.candidate.sha256);
  assert.equal(second.proposal.evidenceId, "verified-source-choice");
  assert.equal(report.positiveLineage, true);
  assert.deepEqual(JSON.parse(await readFile(join(report.runDirectory, "report.json"), "utf8")), report);
});

test("invalid and timed-out attempts consume budget while a tie retains its incumbent", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ta-strategy-unadmitted-"));
  t.after(() => rm(project, { recursive: true, force: true }));

  const report = await runStrategyTrial(project, {
    model: "fixture-responses", provenance: "test-supplied responses", deadlineMs: 25,
    async propose({ round, arm }, signal) {
      if (round === 1) return { action: "keep-all-occurrences" };
      if (arm === "incumbent") return { action: "outside-trial" };
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
    },
  });
  const [first, second] = report.rounds;
  assert.equal(first.accepted, false);
  assert.equal(second.incumbent.sha256, first.incumbent.sha256);
  assert.equal(second.proposal.evidenceId, "strategies-compared");
  assert.equal(second.arms.incumbent.status, "invalid");
  assert.equal(second.arms.candidate.status, "timeout");
  assert.equal(report.attempts, 4);
  assert.equal(report.positiveLineage, false);
});
