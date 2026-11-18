import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { digestImprovement, encodeImprovement } from "../src/improvement-store.ts";
import { auditInt8LinearMeasurement } from "../src/int8-linear-measure-audit.ts";
import { measureInt8Linear } from "../src/int8-linear-measure.ts";
import { runInt8LinearTrial } from "../src/int8-linear-trial.ts";

const v1 = JSON.parse(await readFile(new URL("./fixtures/int8-measure-v1.json", import.meta.url), "utf8"));
const cc = "/usr/bin/cc";
async function setup(t: { after: Function }) {
  const root = await mkdtemp(join(tmpdir(), "ta-int8-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "packet.json"), dir = join(root, "measurement");
  await writeFile(input, v1.packetUtf8);
  await mkdir(dir);
  const trial = await runInt8LinearTrial(root, input);
  assert.equal(trial.receiptSha256, v1.trialReceiptSha256);
  async function seal(report = structuredClone(v1.report), harness = v1.harness) {
    const data = encodeImprovement(report);
    const receipt = encodeImprovement({ ...v1.receipt, reportSha256: digestImprovement(data), harnessSha256: digestImprovement(harness) });
    await writeFile(join(dir, "report.json"), data);
    await writeFile(join(dir, "harness.c"), harness);
    await writeFile(join(dir, "receipt.json"), receipt);
    return digestImprovement(receipt);
  }
  return { root, dir, trial, seal, audit: (sha: string) => auditInt8LinearMeasurement(dir, sha, trial.runDirectory) };
}

test("authentic v1 measurement from the frozen package has a replayable decision without rebuilding native objects", async t => {
  const { dir, trial, seal } = await setup(t);
  const sha = await seal();
  assert.equal(sha, v1.measurementReceiptSha256);
  const module = new URL("../src/int8-linear-measure-audit.ts", import.meta.url).href;
  const start = "const {auditInt8LinearMeasurement} = await import(process.argv[1]); console.log(JSON.stringify(await auditInt8LinearMeasurement(...process.argv.slice(2))));";
  // The permission model denies child processes and file writes for this entire audit.
  const verified = JSON.parse(execFileSync(process.execPath, ["--permission", "--allow-fs-read=*", "--input-type=module", "-e",
    start, module, dir, sha, trial.runDirectory], { encoding: "utf8" }));
  assert.equal(verified.status, "verified");
  assert.equal(verified.measurementReceiptSha256, sha);
  assert.equal(verified.trialReceiptSha256, v1.trialReceiptSha256);
  assert.deepEqual(verified.selection, v1.report.selection);
  assert.equal(verified.timingEvidence, "recorded-on-host");
  assert.equal(verified.binaryEvidence, "digests-only");
});

test("rehashed unsupported claims about samples, counts, code, options, medians and winners are rejected", async t => {
  const { seal, audit } = await setup(t);
  for (const change of [
    r => { r.samples[0].first = "sparse"; }, r => { r.samples.pop(); },
    r => { r.medianNs.dense += 1; }, r => { r.work.denseMacsPerBatch += 1; },
    r => { r.verification.outputsChecked++; }, r => { r.artifacts.dense.sourceSha256 = "0".repeat(64); },
    r => { r.artifacts.dense.args = []; }, r => { r.artifacts.linkArgs = []; },
    r => { r.selection = { kernel: "unsupported", reason: "paired-median-win" }; },
    r => { r.verifiedOnSecondHost = true; },
  ]) {
    const report = structuredClone(v1.report);
    change(report);
    await assert.rejects(audit(await seal(report)));
  }
  await assert.rejects(audit(await seal(v1.report, v1.harness + "/* different harness */\n")));
  await assert.rejects(audit("0".repeat(64)), /receipt|digest|sha/i);
});

test("audit refuses duplicate members even when all submitted digests are recomputed", async t => {
  const { dir, seal, audit } = await setup(t);
  await seal();
  const text = encodeImprovement(v1.report).replace('"schemaVersion": 1', '"schemaVersion": 2, "schemaVersion": 1');
  const raw = encodeImprovement({ ...v1.receipt, reportSha256: digestImprovement(text) });
  await writeFile(join(dir, "report.json"), text);
  await writeFile(join(dir, "receipt.json"), raw);
  await assert.rejects(audit(digestImprovement(raw)), /duplicate/i);
});

test("measured native input and a rejected trial both survive mode-appropriate audits", {
  skip: !existsSync(cc) || !["darwin", "linux"].includes(process.platform),
}, async t => {
  const { root, trial } = await setup(t);
  const measured = await measureInt8Linear(root, trial.runDirectory, trial.receiptSha256, cc);
  const verified = await auditInt8LinearMeasurement(measured.runDirectory, measured.receiptSha256, trial.runDirectory);
  assert.equal(verified.measuredStatus, "measured");
  assert.deepEqual(verified.selection, measured.report.selection);
  const input = JSON.parse(v1.packetUtf8);
  input.expected[0][0]++;
  const path = join(root, "wrong.json");
  await writeFile(path, JSON.stringify(input));
  const bad = await runInt8LinearTrial(root, path);
  const rejected = await measureInt8Linear(root, bad.runDirectory, bad.receiptSha256, "/unavailable/compiler");
  const failed = await auditInt8LinearMeasurement(rejected.runDirectory, rejected.receiptSha256, bad.runDirectory);
  assert.equal(failed.measuredStatus, "failed");
  assert.equal(failed.timingEvidence, "none");
  assert.equal(failed.binaryEvidence, "none");
  await assert.rejects(auditInt8LinearMeasurement(measured.runDirectory, measured.receiptSha256, bad.runDirectory));
});

test("seven paired wins and both median thresholds are needed for a latency winner", async t => {
  const { seal, audit } = await setup(t);
  for (const [cost, wins, expected] of [[19999, 8, null], [20000, 6, null], [20000, 7, "dense"]] as const) {
    const report = structuredClone(v1.report);
    report.samples = Array.from({ length: 8 }, (_, i) => ({ first: i % 2 ? "sparse" : "dense",
      denseNs: cost, sparseNs: i < wins ? 25000 : cost }));
    report.medianNs = { dense: cost, sparse: 25000 };
    report.selection = { kernel: expected, reason: expected ? "paired-median-win" : "inconclusive" };
    assert.deepEqual((await audit(await seal(report))).selection, report.selection);
    report.selection = { kernel: "sparse", reason: "paired-median-win" };
    await assert.rejects(audit(await seal(report)));
  }
});

test("a native counterexample must address the exact expected cell and allow the stated remaining mismatch count", async t => {
  const { seal, audit } = await setup(t);
  const report = structuredClone(v1.report);
  const packet = JSON.parse(v1.packetUtf8);
  const last = packet.expected.length - 1, lastRow = packet.expected[last].length - 1;
  const answer = packet.expected[last][lastRow];
  report.status = "failed";
  report.samples = [];
  report.medianNs = null;
  report.selection = { kernel: null, reason: "native-mismatch" };
  report.verification.firstMismatch = { vector: last, output: lastRow, expected: answer, reference: answer, dense: answer + 1, sparse: answer };
  report.verification.mismatchingOutputs = 1;
  const counterexample = await audit(await seal(report));
  assert.equal(counterexample.measuredStatus, "failed");
  assert.equal(counterexample.timingEvidence, "none");
  assert.equal(counterexample.binaryEvidence, "digests-only");
  report.verification.mismatchingOutputs = 2;
  await assert.rejects(audit(await seal(report)));
  report.verification.mismatchingOutputs = 1;
  report.verification.firstMismatch.reference++;
  await assert.rejects(audit(await seal(report)));
});

test("calibration, costs and the measured decision are checked when v2 outer digests are recomputed", {
  skip: !existsSync(cc) || !["darwin", "linux"].includes(process.platform),
}, async t => {
  const { root, trial } = await setup(t);
  const measured = await measureInt8Linear(root, trial.runDirectory, trial.receiptSha256, cc);
  const original = JSON.parse(await readFile(join(measured.runDirectory, "receipt.json"), "utf8"));
  assert.equal(original.method, "int8-linear-measure@2");
  for (const change of [
    r => { r.calibration.probes[0].repeats++; },
    r => { r.calibration.probes[0].first = "sparse"; },
    r => { r.calibration.chosenRepeats++; },
    r => { r.calibration.reason = "invented"; },
    r => { r.calibration.maxRepeats++; },
    r => { r.calibration.probes = []; },
    r => { r.work.totalDenseMacs++; },
    r => { r.work.calibrationRepeats++; },
    r => { r.work.totalRepeatsPerKernel++; },
    r => { r.selection.kernel = "unsupported"; },
  ]) {
    const report = structuredClone(measured.report);
    change(report);
    const raw = encodeImprovement(report);
    const receipt = encodeImprovement({ ...original, reportSha256: digestImprovement(raw) });
    await writeFile(join(measured.runDirectory, "report.json"), raw);
    await writeFile(join(measured.runDirectory, "receipt.json"), receipt);
    await assert.rejects(auditInt8LinearMeasurement(measured.runDirectory, digestImprovement(receipt), trial.runDirectory));
  }
});
