import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { measureInt8Linear } from "../src/int8-linear-measure.ts";
import { runInt8LinearTrial } from "../src/int8-linear-trial.ts";

const cc = "/usr/bin/cc";
const canCompile = ["darwin", "linux"].includes(process.platform) && existsSync(cc);
const input = { schemaVersion: 1, weights: [[2, 0], [0, -5]], bias: [1, 3],
  inputs: [[0, 0], [-128, 127], [5, -4]], expected: [[1, 3], [-255, -632], [11, 23]] };

async function setup(t: {after: Function}, expected = input.expected) {
  const workspace = await mkdtemp(join(tmpdir(), "ta-int8-measure-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const packet = join(workspace, "packet.json");
  await writeFile(packet, JSON.stringify({ ...input, expected }));
  return { workspace, trial: await runInt8LinearTrial(workspace, packet, "macs") };
}

function quoted(path: string) {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

function assertNoTiming(report: { work: object; calibration: unknown }) {
  assert.equal(report.calibration, null);
  for (const [field, count] of Object.entries(report.work)) {
    if (field !== "clock" && field !== "unit") assert.equal(count, 0, field);
  }
}

test("native kernels are verified on every scalar before balanced paired timings and archive their evidence", { skip: !canCompile }, async t => {
  const { workspace, trial } = await setup(t);
  const result = await measureInt8Linear(workspace, trial.runDirectory, trial.receiptSha256, cc);
  const { report } = result;
  assert.equal(report.status, "measured");
  assert.equal(report.trialReceiptSha256, trial.receiptSha256);
  assert.deepEqual(report.verification, { vectorsChecked: 3, outputsChecked: 6, firstMismatch: null });
  assert.equal(report.samples.length, 8);
  assert.equal(report.work.warmupPairs, 2);
  for (const [index, row] of report.samples.entries()) {
    assert.equal(row.first, index % 2 ? "sparse" : "dense");
    assert.ok(row.denseNs > 0 && row.sparseNs > 0);
  }
  assert.ok(report.medianNs.dense > 0 && report.medianNs.sparse > 0);
  assert.ok(report.artifacts.dense.objectBytes > 0 && report.artifacts.sparse.objectBytes > 0);
  assert.ok(["dense", "sparse", null].includes(report.selection.kernel));
  assert.match(report.compiler.sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(JSON.parse(await readFile(join(result.runDirectory, "report.json"), "utf8")), report);
});

test("a failed numerical trial has no timings or compiler invocation", async t => {
  const { workspace, trial } = await setup(t, [[0,0], [0,0], [0,0]]);
  const { report } = await measureInt8Linear(workspace, trial.runDirectory, trial.receiptSha256, "/nonexistent/c-compiler");
  assert.equal(report.status, "failed");
  assertNoTiming(report);
  assert.equal(report.samples.length, 0);
  assert.equal(report.selection.kernel, null);
});

test("archived C replaced after its initial verification is never used as compiler input", { skip: !canCompile }, async t => {
  const { workspace, trial } = await setup(t);
  const archived = join(trial.runDirectory, "dense.c");
  const wrapper = join(workspace, "compiler-with-archive-change");
  await writeFile(wrapper, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo '#error archive changed' > " + quoted(archived) + "; fi\nexec /usr/bin/cc \"$@\"\n");
  await chmod(wrapper, 0o700);
  const { report } = await measureInt8Linear(workspace, trial.runDirectory, trial.receiptSha256, wrapper);
  assert.equal(report.status, "measured");
  assert.match(await readFile(archived, "utf8"), /archive changed/);
  await assert.rejects(measureInt8Linear(workspace, trial.runDirectory, trial.receiptSha256, cc), /differ|budget/iu);
});

test("a wrong compiled result yields an archived counterexample and no latency winner", { skip: !canCompile }, async t => {
  const { workspace, trial } = await setup(t);
  const wrapper = join(workspace, "compiler-with-incorrect-codegen");
  const substitute = join(workspace, "test-substitute.c");
  await writeFile(substitute, "#include <stdint.h>\nvoid ta_linear(const int8_t *x, int32_t *y) { (void)x; y[0]=0; y[1]=0; }\n");
  await writeFile(wrapper, "#!/bin/sh\nfor a do case \"$a\" in dense.c|*/dense.c) cp " + quoted(substitute) +
    " \"$a\" ;; esac; done\nexec /usr/bin/cc \"$@\"\n");
  await chmod(wrapper, 0o700);
  const { report } = await measureInt8Linear(workspace, trial.runDirectory, trial.receiptSha256, wrapper);
  assert.equal(report.status, "failed");
  assert.deepEqual(report.verification.firstMismatch, { vector: 0, output: 0, expected: 1, reference: 1, dense: 0, sparse: 1 });
  assert.equal(report.verification.mismatchingOutputs, 6);
  assertNoTiming(report);
  assert.equal(report.samples.length, 0);
  assert.equal(report.selection.kernel, null);
});

test("calibration uses measured work on both real kernels and preserves fresh independent sample pairs", { skip: !canCompile }, async t => {
  const { workspace, trial } = await setup(t);
  const clock = join(workspace, "clock.c");
  const wrapper = join(workspace, "deterministic-compiler");
  await writeFile(wrapper, "#!/bin/sh\nfor arg do\n  case \"$arg\" in\n" +
    "    dense.c) exec /usr/bin/cc \"$@\" -Uta_linear -Dta_linear=real_dense ;;\n" +
    "    sparse.c) exec /usr/bin/cc \"$@\" -Uta_linear -Dta_linear=real_sparse ;;\n" +
    "    driver.c) exec /usr/bin/cc \"$@\" -Dclock_gettime=simulated_time " + quoted(clock) + " ;;\n" +
    "  esac\ndone\nexec /usr/bin/cc \"$@\"\n");
  await chmod(wrapper, 0o700);
  for (const [scenario, denseCost, sparseCost, end, selected] of [
    ["tie after calibration", 4, 4, "target-reached", null],
    ["near tie", 21, 22, "target-reached", null],
    ["clear advantage", 1, 3, "target-reached", "dense"],
    ["sparse advantage", 3, 1, "target-reached", "sparse"],
    ["under-resolution at work cap", 0, 1, "work-cap", null],
    ["projected slow-arm limit", 1, 100, "slow-arm-cap", null],
  ] as const) {
    await writeFile(clock, `#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <time.h>
static uint64_t now;
void real_dense(const int8_t *, int32_t *);
void real_sparse(const int8_t *, int32_t *);
void ta_dense(const int8_t *x, int32_t *y) { real_dense(x, y); now += ${denseCost}u; }
void ta_sparse(const int8_t *x, int32_t *y) { real_sparse(x, y); now += ${sparseCost}u; }
int simulated_time(clockid_t clock, struct timespec *out) {
    (void)clock; out->tv_sec = (time_t)(now / 1000000000u); out->tv_nsec = (long)(now % 1000000000u); return 0;
}
`);
    const result = scenario === "clear advantage"
      ? JSON.parse(execFileSync(process.execPath, ["src/cli.ts", "--workspace", workspace, "int8-linear-measure", trial.runDirectory,
        trial.receiptSha256, wrapper], { encoding: "utf8", timeout: 45000 }))
      : await measureInt8Linear(workspace, trial.runDirectory, trial.receiptSha256, wrapper);
    const { report } = result;
    assert.equal(report.method, "int8-linear-measure@2", scenario);
    assert.equal(JSON.parse(await readFile(join(result.runDirectory, "receipt.json"), "utf8")).method, report.method);
    assert.equal(report.status, "measured");
    const cal = report.calibration;
    assert.ok(cal);
    assert.equal(cal.reason, end, scenario);
    assert.equal(report.selection.kernel, selected, scenario);
    assert.equal(cal.initialRepeats, 4096);
    assert.equal(cal.maxRepeats, 87381);
    assert.equal(cal.targetNs, 100000);
    assert.equal(cal.slowLimitNs, 2000000);
    let expectedRepeats = cal.initialRepeats;
    for (const [i, probe] of cal.probes.entries()) {
      assert.deepEqual(probe, { first: i % 2 ? "sparse" : "dense", repeats: expectedRepeats,
        denseNs: expectedRepeats * 3 * denseCost, sparseNs: expectedRepeats * 3 * sparseCost });
      expectedRepeats = Math.min(cal.maxRepeats, 2 * expectedRepeats);
    }
    assert.equal(cal.chosenRepeats, cal.probes.at(-1).repeats);
    if (end === "work-cap") assert.equal(cal.chosenRepeats, cal.maxRepeats);
    if (end === "slow-arm-cap") assert.equal(cal.probes.length, 1);
    if (scenario === "near tie") assert.equal(cal.probes.length, 1);
    if (scenario === "tie after calibration" || scenario === "clear advantage") assert.ok(cal.probes.length > 1);
    if (scenario === "clear advantage") {
      assert.ok(cal.probes[0].denseNs < 20000);
      assert.ok(report.medianNs.dense >= 20000);
    }
    assert.equal(report.work.calibrationPairs, cal.probes.length);
    assert.equal(report.work.calibrationRepeats, cal.probes.reduce((n, row) => n + row.repeats, 0));
    assert.equal(report.work.totalRepeatsPerKernel, report.work.calibrationRepeats + 10 * cal.chosenRepeats);
    assert.equal(report.work.totalVectorsPerKernel, report.work.totalRepeatsPerKernel * 3);
    assert.equal(report.work.totalDenseMacs, report.work.totalVectorsPerKernel * 4);
    assert.equal(report.work.totalSparseMacs, report.work.totalVectorsPerKernel * 2);
    assert.equal(report.samples.length, 8);
    for (const [i, sample] of report.samples.entries()) {
      assert.deepEqual(sample, { first: i % 2 ? "sparse" : "dense",
        denseNs: cal.chosenRepeats * 3 * denseCost, sparseNs: cal.chosenRepeats * 3 * sparseCost });
    }
  }
});
