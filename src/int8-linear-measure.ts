import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import { readVerifiedInt8Trial } from "./int8-linear-trial.ts";
import { writeLocalArchive } from "./local-archive.ts";

const run = promisify(execFile);
const flags = ["-std=c11", "-O3", "-fno-lto"];
const warmupPairs = 2;
const samplePairs = 8;
const targetNs = 100000;
const slowLimitNs = 2000000;
const method = "int8-linear-measure@2";
type Layout = "dense" | "sparse";
type Sample = { first: Layout; denseNs: number; sparseNs: number };
type Probe = Sample & { repeats: number };
type Packet = { weights: number[][]; bias: number[]; inputs: number[][]; expected: number[][] };

function repeatBounds(cols: number, rows: number, vectors: number) {
  const macs = cols * rows * vectors;
  return {
    initialRepeats: Math.max(1, Math.min(4096, Math.floor(32768 / vectors), Math.floor(524288 / macs))),
    maxRepeats: Math.max(1, Math.min(131072, Math.floor(262144 / vectors), Math.floor(16777216 / macs))),
  };
}

export function int8MeasureHarness(cols: number, rows: number, vectors: number) {
  const { initialRepeats, maxRepeats } = repeatBounds(cols, rows, vectors);
  // The measured translation units are built separately without LTO. Results escape each timed loop.
  return `#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#define COLS ${cols}u
#define ROWS ${rows}u
#define VECTORS ${vectors}u
#define INITIAL_REPEATS ${initialRepeats}u
#define MAX_REPEATS ${maxRepeats}u
void ta_dense(const int8_t *, int32_t *);
void ta_sparse(const int8_t *, int32_t *);
typedef void (*kernel)(const int8_t *, int32_t *);
static int8_t inputs[VECTORS][COLS];
static int32_t reference[VECTORS][ROWS], result[ROWS];
static volatile uint32_t sink;

static uint64_t now_ns(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) exit(2);
    return (uint64_t)t.tv_sec * UINT64_C(1000000000) + (uint64_t)t.tv_nsec;
}

static uint64_t batch(kernel fn, unsigned repeats) {
    uint32_t sum = 0;
    uint64_t before = now_ns();
    for (unsigned i = 0; i < repeats; ++i) {
        for (unsigned v = 0; v < VECTORS; ++v) {
            fn(inputs[v], result);
            sum += (uint32_t)result[(i + v) % ROWS];
        }
    }
    sink ^= sum;
    return now_ns() - before;
}

static void pair(unsigned index, unsigned repeats, uint64_t *d, uint64_t *s) {
    if ((index & 1u) == 0u) { *d = batch(ta_dense, repeats); *s = batch(ta_sparse, repeats); }
    else { *s = batch(ta_sparse, repeats); *d = batch(ta_dense, repeats); }
}

int main(void) {
    FILE *samples = fopen("samples.txt", "r");
    if (!samples) return 2;
    for (unsigned v = 0; v < VECTORS; ++v) {
        for (unsigned c = 0; c < COLS; ++c) {
            int x;
            if (fscanf(samples, "%d", &x) != 1 || x < -128 || x > 127) return 2;
            inputs[v][c] = (int8_t)x;
        }
        for (unsigned r = 0; r < ROWS; ++r) {
            if (fscanf(samples, "%" SCNd32, &reference[v][r]) != 1) return 2;
        }
    }
    fclose(samples);
    unsigned wrong = 0, first_v = 0, first_r = 0;
    int32_t first_d = 0, first_s = 0;
    for (unsigned v = 0; v < VECTORS; ++v) {
        int32_t d[ROWS], s[ROWS];
        ta_dense(inputs[v], d);
        ta_sparse(inputs[v], s);
        for (unsigned r = 0; r < ROWS; ++r) {
            if (d[r] != reference[v][r] || s[r] != reference[v][r]) {
                if (wrong == 0) {
                    first_v = v; first_r = r; first_d = d[r]; first_s = s[r];
                }
                ++wrong;
            }
        }
    }
    if (wrong) {
        printf("X %u %u %" PRId32 " %" PRId32 " %u\\n", first_v, first_r, first_d, first_s, wrong);
        return 0;
    }
    unsigned repeats = INITIAL_REPEATS;
    uint64_t d, s;
    for (unsigned j = 0;; ++j) {
        pair(j, repeats, &d, &s);
        printf("P %c %u %" PRIu64 " %" PRIu64 "\\n", (j & 1u) ? 'S' : 'D', repeats, d, s);
        if ((d >= ${targetNs}u && s >= ${targetNs}u) || repeats == MAX_REPEATS) break;
        unsigned next = repeats * 2u < MAX_REPEATS ? repeats * 2u : MAX_REPEATS;
        uint64_t slow = d > s ? d : s;
        if (slow > UINT64_C(${slowLimitNs}) * repeats / next) break;
        repeats = next;
    }
    for (unsigned j = 0; j < ${samplePairs + warmupPairs}u; ++j) {
        pair(j, repeats, &d, &s);
        if (j >= ${warmupPairs}u) {
            printf("%c %" PRIu64 " %" PRIu64 "\\n", (j & 1u) ? 'S' : 'D', d, s);
        }
    }
    return 0;
}
`;
}

function parseProbeTimings(lines: string[], bounds: ReturnType<typeof repeatBounds>) {
  const probes: Probe[] = [];
  let repeats = bounds.initialRepeats;
  for (const [i, line] of lines.entries()) {
    const match = /^P ([DS]) (\d+) (\d+) (\d+)$/u.exec(line);
    const first: Layout = i % 2 ? "sparse" : "dense";
    if (!match || match[1] !== (first === "dense" ? "D" : "S") || Number(match[2]) !== repeats) {
      throw new Error("Invalid native calibration order or repeats.");
    }
    const [denseNs, sparseNs] = match.slice(3).map(Number);
    if (![denseNs, sparseNs].every(Number.isSafeInteger)) throw new Error("Invalid native calibration time.");
    probes.push({ first, repeats, denseNs, sparseNs });
    const next = Math.min(bounds.maxRepeats, 2 * repeats);
    let reason: "target-reached" | "work-cap" | "slow-arm-cap" | undefined;
    if (Math.min(denseNs, sparseNs) >= targetNs) reason = "target-reached";
    else if (repeats === bounds.maxRepeats) reason = "work-cap";
    else if (Math.max(denseNs, sparseNs) > Math.floor(slowLimitNs * repeats / next)) reason = "slow-arm-cap";
    if (reason) {
      if (i !== lines.length - 1) throw new Error("Native calibration continued beyond its stopping point.");
      return { targetNs, slowLimitNs, ...bounds, chosenRepeats: repeats, reason, probes };
    }
    repeats = next;
  }
  throw new Error("Incomplete native calibration.");
}

function timingWork(calibration: ReturnType<typeof parseProbeTimings> | null, vectors: number, denseMacs: number, sparseMacs: number) {
  const repeats = calibration?.chosenRepeats ?? 0;
  const calibrationRepeats = calibration?.probes.reduce((sum, p) => sum + p.repeats, 0) ?? 0;
  const totalRepeatsPerKernel = calibrationRepeats + repeats * (warmupPairs + samplePairs);
  return { repeats, vectorsPerBatch: repeats * vectors, warmupPairs: calibration ? warmupPairs : 0, samplePairs: calibration ? samplePairs : 0,
    denseMacsPerBatch: denseMacs * repeats, sparseMacsPerBatch: sparseMacs * repeats,
    calibrationPairs: calibration?.probes.length ?? 0, calibrationRepeats, totalRepeatsPerKernel,
    totalVectorsPerKernel: totalRepeatsPerKernel * vectors, totalDenseMacs: totalRepeatsPerKernel * denseMacs,
    totalSparseMacs: totalRepeatsPerKernel * sparseMacs, clock: "CLOCK_MONOTONIC", unit: "ns/batch" };
}

function choose(samples: Sample[]) {
  function median(values: number[]) {
    const ordered = values.toSorted((a, b) => a - b);
    return (ordered[3] + ordered[4]) / 2;
  }
  const medianNs = { dense: median(samples.map(s => s.denseNs)), sparse: median(samples.map(s => s.sparseNs)) };
  const fastest: Layout = medianNs.dense <= medianNs.sparse ? "dense" : "sparse";
  const slow = fastest === "dense" ? "sparse" : "dense";
  const wins = samples.filter(s => fastest === "dense" ? s.denseNs <= 0.95 * s.sparseNs : s.sparseNs <= 0.95 * s.denseNs).length;
  const acceptable = medianNs[fastest] >= 20000 && medianNs[fastest] <= 0.9 * medianNs[slow] && wins >= 7;
  return { medianNs, selection: { kernel: acceptable ? fastest : null, reason: acceptable ? "paired-median-win" : "inconclusive" } };
}

async function identifyCompiler(requestedPath: string) {
  if (!isAbsolute(requestedPath)) throw new Error("Choose a trusted compiler by its absolute executable path.");
  const path = await realpath(requestedPath);
  if (!(await stat(path)).isFile()) throw new Error("Expected a regular compiler executable.");
  await access(path, constants.X_OK);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return { requestedPath, path, sha256: digest.digest("hex") };
}

async function archive<T>(workspace: string, report: T, harness: string, trialReceiptSha256: string) {
  const json = encodeImprovement(report);
  const receipt = encodeImprovement({ schemaVersion: 1, method, trialReceiptSha256,
    reportSha256: digestImprovement(json), harnessSha256: digestImprovement(harness) });
  const runDirectory = await writeLocalArchive(workspace, "int8-measure", { "report.json": json, "harness.c": harness, "receipt.json": receipt });
  return { runDirectory, receiptSha256: digestImprovement(receipt), report };
}

export async function measureInt8Linear(workspace: string, trialDir: string, receiptSha256: string, compilerPath: string) {
  const trial = await readVerifiedInt8Trial(trialDir, receiptSha256);
  const packet = JSON.parse(trial.packet.toString("utf8")) as Packet;
  const { inputFeatures, outputFeatures, vectors } = trial.report.shape;
  const harness = int8MeasureHarness(inputFeatures, outputFeatures, vectors);
  const base = { schemaVersion: 1, method, trialReceiptSha256: receiptSha256,
    host: { platform: process.platform, arch: process.arch, osRelease: release(), cpuModel: cpus()[0]?.model ?? null, node: process.version } };
  const empty = { status: "failed" as const, calibration: null, work: timingWork(null, vectors, trial.report.dense.macsTotal, trial.report.sparse.macsTotal),
    samples: [] as Sample[], medianNs: null, selection: { kernel: null, reason: "trial-rejected" } };
  if (trial.report.status !== "passed") {
    return archive(workspace, { ...base, ...empty, compiler: null, artifacts: null,
      verification: { vectorsChecked: 0, outputsChecked: 0, firstMismatch: trial.report.verification.firstMismatch } }, harness, receiptSha256);
  }
  if (!["linux", "darwin"].includes(process.platform)) throw new Error("Native int8 measurement requires Linux or macOS.");
  const id = await identifyCompiler(compilerPath);
  const scratch = await mkdtemp(join(tmpdir(), "ta-int8-native-"));
  try {
    const execution = { cwd: scratch, env: { PATH: dirname(id.path) + ":/usr/bin:/bin", TMPDIR: scratch, LC_ALL: "C" },
      encoding: "utf8" as const, timeout: 30000, killSignal: "SIGKILL" as const, maxBuffer: 128 * 1024 };
    const version = (await run(id.path, ["--version"], { ...execution, timeout: 10000 })).stdout.trim();
    const compiler = { ...id, version, flags };
    const oracle = packet.inputs.map(input => packet.weights.map((row, r) =>
      Number(row.reduce((sum, w, i) => sum + BigInt(w) * BigInt(input[i]), BigInt(packet.bias[r])))));
    const feed = packet.inputs.map((x, i) => x.join(" ") + " " + oracle[i].join(" ")).join("\n") + "\n";
    // Only regenerate from verified bytes. No compiler argument references the user-controlled archive.
    await Promise.all([["dense.c", trial.denseC], ["sparse.c", trial.sparseC], ["driver.c", harness], ["samples.txt", feed]]
      .map(([name, data]) => writeFile(join(scratch, name), data, { flag: "wx", mode: 0o600 })));

    async function compile(layout: Layout, source: string) {
      const args = [...flags, "-Dta_linear=ta_" + layout, "-c", layout + ".c", "-o", layout + ".o"];
      const start = performance.now();
      await run(id.path, args, execution);
      const compileMs = performance.now() - start;
      const object = await readFile(join(scratch, layout + ".o"));
      return { sourceBytes: Buffer.byteLength(source), sourceSha256: digestImprovement(source),
        objectBytes: object.length, objectSha256: digestImprovement(object), compileMs, args };
    }
    const dense = await compile("dense", trial.denseC);
    const sparse = await compile("sparse", trial.sparseC);
    const linkArgs = [...flags, "driver.c", "dense.o", "sparse.o", "-o", "bench"];
    const linkStart = performance.now();
    await run(id.path, linkArgs, execution);
    const linkMs = performance.now() - linkStart;
    const executable = await readFile(join(scratch, "bench"));
    const artifacts = { dense, sparse, executableBytes: executable.length, executableSha256: digestImprovement(executable), linkMs, linkArgs };
    const lines = (await run(join(scratch, "bench"), [], execution)).stdout.trim().split("\n");
    const verification = { vectorsChecked: vectors, outputsChecked: vectors * outputFeatures, firstMismatch: null };
    if (lines.length === 1) {
      const hit = /^X (\d+) (\d+) (-?\d+) (-?\d+) (\d+)$/u.exec(lines[0]);
      if (!hit) throw new Error("Invalid numeric result from native measurement.");
      const [v, r, d, s, mismatchingOutputs] = hit.slice(1).map(Number);
      if (!packet.expected[v] || r >= outputFeatures || ![d, s].every(x => Number.isInteger(x) && x >= -2147483648 && x <= 2147483647)
          || mismatchingOutputs < 1 || mismatchingOutputs > verification.outputsChecked
          || (d === oracle[v][r] && s === oracle[v][r])) throw new Error("Invalid native counterexample.");
      const firstMismatch = { vector: v, output: r, expected: packet.expected[v][r], reference: oracle[v][r], dense: d, sparse: s };
      return archive(workspace, { ...base, ...empty, selection: { kernel: null, reason: "native-mismatch" }, compiler, artifacts,
        verification: { ...verification, firstMismatch, mismatchingOutputs } }, harness, receiptSha256);
    }
    if (lines.length <= samplePairs) throw new Error("Incomplete native measurement samples.");
    const calibration = parseProbeTimings(lines.slice(0, -samplePairs), repeatBounds(inputFeatures, outputFeatures, vectors));
    const samples = lines.slice(-samplePairs).map((line, i): Sample => {
      const match = /^([DS]) (\d+) (\d+)$/u.exec(line);
      const first: Layout = i % 2 ? "sparse" : "dense";
      if (!match || match[1] !== (first === "dense" ? "D" : "S")) throw new Error("Invalid native measurement order.");
      const [denseNs, sparseNs] = match.slice(2).map(Number);
      if (![denseNs, sparseNs].every(Number.isSafeInteger)) throw new Error("Invalid native measurement time.");
      return { first, denseNs, sparseNs };
    });
    const work = timingWork(calibration, vectors, trial.report.dense.macsTotal, trial.report.sparse.macsTotal);
    return archive(workspace, { ...base, status: "measured" as const, compiler, artifacts, verification, samples, calibration, work,
      ...choose(samples) }, harness, receiptSha256);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
