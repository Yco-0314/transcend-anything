import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { archiveObjectTrial, evaluateObject, replayObjectTrial } from "../src/object-trial.ts";

const seed = fileURLToPath(new URL("../examples/report-formatter/", import.meta.url));

test("a public behavior gain cannot mask a regression in the object trial", async (t) => {
  const candidate = await mkdtemp(join(tmpdir(), "ta-object-test-"));
  t.after(() => rm(candidate, { recursive: true, force: true }));
  await cp(seed, candidate, { recursive: true });
  await writeFile(join(candidate, "tags.mjs"), 'export const formatTags = () => "";\n');

  const report = await evaluateObject(seed, candidate);
  assert.equal(report.valid, true);
  assert.equal(report.improvements, 1);
  assert.equal(report.regressions, 1);
  assert.equal(report.eligible, false);
  assert.equal(report.baseline.length, 9);
  assert.equal(report.baseline.filter(({ pass }) => pass).length, 4);
  assert.deepEqual(
    report.candidate.filter(({ objective }) => objective === "normalize-title"),
    report.baseline.filter(({ objective }) => objective === "normalize-title"),
  );
});

test("an archived object trial replays after the live source changes and checks its lineage", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ta-object-replay-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const baseline = join(project, "live-baseline");
  const candidate = join(project, "live-candidate");
  await Promise.all([cp(seed, baseline, { recursive: true }), cp(seed, candidate, { recursive: true })]);
  await mkdir(join(baseline, ".git"));
  await writeFile(join(baseline, ".git", "local-only"), "ignored by capture");
  await writeFile(join(candidate, "title.mjs"), 'export const normalizeTitle = (title) => title.trim().replace(/\\s+/gu, " ");\n');

  const first = await archiveObjectTrial(project, baseline, candidate);
  assert.equal(first.candidateSource, "object");
  assert.equal(first.eligible, true);
  assert.equal(first.improvements, 2);
  assert.notEqual(first.baselineSourceSha256, first.candidateSourceSha256);
  await assert.rejects(readFile(join(first.runDirectory, "baseline", ".git", "local-only")), { code: "ENOENT" });
  await rm(baseline, { recursive: true });
  await writeFile(join(candidate, "title.mjs"), 'throw new Error("live source changed");\n');
  assert.deepEqual(await replayObjectTrial(first.runDirectory), { ...first, reproduced: true });

  const firstCandidate = join(first.runDirectory, "candidate");
  const second = await archiveObjectTrial(project, firstCandidate, firstCandidate);
  assert.equal(second.baselineSourceSha256, first.candidateSourceSha256);
  assert.equal(second.eligible, false);

  const reportFile = join(first.runDirectory, "report.json");
  await writeFile(reportFile, JSON.stringify({ ...first, suiteSha256: "0".repeat(64) }));
  await assert.rejects(replayObjectTrial(first.runDirectory), /suite/i);
  await writeFile(reportFile, JSON.stringify(first));
  await writeFile(join(firstCandidate, "title.mjs"), "// archived source changed\n");
  await assert.rejects(replayObjectTrial(first.runDirectory), /snapshot/i);
});
