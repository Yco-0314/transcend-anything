import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { digestImprovement } from "./improvement-store.ts";
import { readVerifiedInt8Trial } from "./int8-linear-trial.ts";
import { readBounded } from "./local-archive.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

type JsonObject = Record<string, unknown>;
type Version = 1 | 2;
type Layout = "dense" | "sparse";
type Trial = Awaited<ReturnType<typeof readVerifiedInt8Trial>>;
type Decision = { kernel: Layout | null; reason: string };
type Pair = { first: Layout; denseNs: number; sparseNs: number };
const flags = ["-std=c11", "-O3", "-fno-lto"];
const digest = /^[a-f0-9]{64}$/u;
const workKeys = ["repeats", "vectorsPerBatch", "warmupPairs", "samplePairs", "denseMacsPerBatch", "sparseMacsPerBatch", "clock", "unit"];
const calibrationWorkKeys = ["calibrationPairs", "calibrationRepeats", "totalRepeatsPerKernel", "totalVectorsPerKernel", "totalDenseMacs", "totalSparseMacs"];

// Fingerprint of the installed @1 harness from commit 9505f0b with its four numeric macros normalized.
const v1HarnessTemplate = "e751ede43672f12c2185ae0dabbf28528df5fbcce42d262db518e6a8e9a392f6";

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error("Invalid int8 measurement evidence: " + field + ".");
}

function shape(value: unknown, keys: string[], field: string): JsonObject {
  check(value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), field);
  return value as JsonObject;
}

function text(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && value.length <= max && (empty || value.length > 0) && !value.includes("\0");
}

function integer(value: unknown, low = 0, high = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= low && value <= high;
}

function sha(value: unknown): value is string {
  return typeof value === "string" && digest.test(value);
}

function nonnegative(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

async function bytesAt(dir: string, name: string, checksum: unknown, max: number) {
  check(sha(checksum), name + " digest");
  const data = await readBounded(join(dir, name), max);
  check(digestImprovement(data) === checksum, name + " SHA-256");
  return data;
}

function checkCompiler(report: JsonObject, trial: Trial) {
  const info = shape(report.compiler, ["requestedPath", "path", "sha256", "version", "flags"], "compiler identity");
  check([info.requestedPath, info.path].every(v => text(v, 4096) && posix.isAbsolute(v))
    && sha(info.sha256) && text(info.version, 128 * 1024, true) && isDeepStrictEqual(info.flags, flags), "compiler identity");
  const binaries = shape(report.artifacts, ["dense", "sparse", "executableBytes", "executableSha256", "linkMs", "linkArgs"], "compiled artifacts");
  for (const [layout, source] of [["dense", trial.denseC], ["sparse", trial.sparseC]] as const) {
    const obj = shape(binaries[layout], ["sourceBytes", "sourceSha256", "objectBytes", "objectSha256", "compileMs", "args"], layout + " object");
    check(obj.sourceBytes === Buffer.byteLength(source) && obj.sourceSha256 === digestImprovement(source)
      && integer(obj.objectBytes, 1) && sha(obj.objectSha256) && nonnegative(obj.compileMs)
      && isDeepStrictEqual(obj.args, [...flags, "-Dta_linear=ta_" + layout, "-c", layout + ".c", "-o", layout + ".o"]), layout + " compilation");
  }
  check(integer(binaries.executableBytes, 1) && sha(binaries.executableSha256) && nonnegative(binaries.linkMs)
    && isDeepStrictEqual(binaries.linkArgs, [...flags, "driver.c", "dense.o", "sparse.o", "-o", "bench"]), "link evidence");
}

function readPair(value: unknown, index: number, calibration: boolean): Pair {
  const row = shape(value, calibration ? ["first", "denseNs", "sparseNs", "repeats"] : ["first", "denseNs", "sparseNs"], "timing row");
  const first = index % 2 === 0 ? "dense" : "sparse";
  check(row.first === first && integer(row.denseNs) && integer(row.sparseNs), "timing order and nanoseconds");
  return { first, denseNs: row.denseNs, sparseNs: row.sparseNs };
}

function calibrationCounts(trace: unknown, initial: number, maximum: number) {
  const cal = shape(trace, ["targetNs", "slowLimitNs", "initialRepeats", "maxRepeats", "chosenRepeats", "reason", "probes"], "calibration");
  check(cal.initialRepeats === initial && cal.maxRepeats === maximum && cal.targetNs === 100000 && cal.slowLimitNs === 2000000
    && Array.isArray(cal.probes) && cal.probes.length > 0 && cal.probes.length <= 1 + Math.ceil(Math.log2(maximum / initial)), "calibration budgets");
  let repeats = initial, cost = 0;
  for (let i = 0; i < cal.probes.length; i++) {
    const row = cal.probes[i];
    const pair = readPair(row, i, true);
    check(row.repeats === repeats, "calibration repetition sequence");
    cost += repeats;
    const next = Math.min(repeats * 2, maximum);
    const fastest = Math.min(pair.denseNs, pair.sparseNs), slowest = Math.max(pair.denseNs, pair.sparseNs);
    const reason = fastest >= 100000 ? "target-reached" : repeats === maximum ? "work-cap"
      : slowest > Math.floor(2000000 * repeats / next) ? "slow-arm-cap" : null;
    if (reason) {
      check(i + 1 === cal.probes.length && cal.reason === reason && cal.chosenRepeats === repeats, "calibration stop");
      return { repeats, probes: i + 1, cost };
    }
    repeats = next;
  }
  throw new Error("Incomplete int8 measurement calibration.");
}

async function checkPlan(version: Version, report: JsonObject, trial: Trial, harness: Buffer) {
  const shapeInfo = trial.report.shape;
  const { inputFeatures: cols, outputFeatures: rows, vectors } = shapeInfo;
  const dense = cols * rows * vectors, sparse = trial.report.sparse.nonzeros * vectors;
  const initial = Math.max(1, Math.min(4096, Math.floor(32768 / vectors), Math.floor(524288 / dense)));
  const work = shape(report.work, version === 1 ? workKeys : [...workKeys, ...calibrationWorkKeys], "work counters");
  let repeats = initial, warmupPairs = 2, samplePairs = 8;
  if (version === 1) {
    let normalized = harness.toString("utf8");
    for (const [key, value] of Object.entries({ COLS: cols, ROWS: rows, VECTORS: vectors, REPEATS: repeats })) {
      const declaration = "#define " + key + " " + value + "u\n";
      check(normalized.includes(declaration), "v1 harness shape or repeat count");
      normalized = normalized.replace(declaration, "#define " + key + " ?u\n");
    }
    check(digestImprovement(normalized) === v1HarnessTemplate && harness.equals(Buffer.from(harness.toString("utf8"))), "v1 harness");
  } else {
    const { int8MeasureHarness } = await import("./int8-linear-measure.ts");
    check(harness.equals(Buffer.from(int8MeasureHarness(cols, rows, vectors))), "v2 harness");
    const maximum = Math.max(1, Math.min(131072, Math.floor(262144 / vectors), Math.floor(16777216 / dense)));
    let probes = 0, cost = 0;
    if (report.status === "measured") {
      ({ repeats, probes, cost } = calibrationCounts(report.calibration, initial, maximum));
    } else {
      check(report.calibration === null, "failed calibration");
      repeats = 0; warmupPairs = 0; samplePairs = 0;
    }
    const total = cost + (samplePairs + warmupPairs) * repeats;
    check(work.calibrationPairs === probes && work.calibrationRepeats === cost && work.totalRepeatsPerKernel === total
      && work.totalVectorsPerKernel === total * vectors && work.totalDenseMacs === total * dense
      && work.totalSparseMacs === total * sparse, "calibration work totals");
  }
  check(work.repeats === repeats && work.warmupPairs === warmupPairs && work.samplePairs === samplePairs
    && work.vectorsPerBatch === vectors * repeats && work.denseMacsPerBatch === dense * repeats
    && work.sparseMacsPerBatch === sparse * repeats && work.clock === "CLOCK_MONOTONIC" && work.unit === "ns/batch", "batch work");
}

function checkedDecision(report: JsonObject): Decision {
  check(Array.isArray(report.samples) && report.samples.length === 8, "eight measured pairs");
  const rows = report.samples.map((row, index) => readPair(row, index, false));
  function middle(key: "denseNs" | "sparseNs") {
    const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
    return BigInt(sorted[3]) + BigInt(sorted[4]);
  }
  const dense = middle("denseNs"), sparse = middle("sparseNs");
  check(isDeepStrictEqual(report.medianNs, { dense: Number(dense) / 2, sparse: Number(sparse) / 2 }), "median nanoseconds");
  const fast = dense <= sparse ? "dense" : "sparse";
  const [lo, hi] = dense <= sparse ? [dense, sparse] : [sparse, dense];
  const wins = rows.filter(row => {
    const before = BigInt(fast === "dense" ? row.denseNs : row.sparseNs);
    const other = BigInt(fast === "dense" ? row.sparseNs : row.denseNs);
    return before * 20n <= other * 19n;
  }).length;
  const kernel = lo >= 40000n && lo * 10n <= hi * 9n && wins >= 7 ? fast : null;
  return { kernel, reason: kernel ? "paired-median-win" : "inconclusive" };
}

function verifyOutcome(report: JsonObject, trial: Trial): Decision {
  const { vectors, outputFeatures: width } = trial.report.shape;
  const outputs = vectors * width;
  if (trial.report.status === "failed") {
    check(report.status === "failed" && report.artifacts === null && report.compiler === null
      && isDeepStrictEqual(report.verification, { vectorsChecked: 0, outputsChecked: 0, firstMismatch: trial.report.verification.firstMismatch }),
    "rejected numerical trial");
    return { kernel: null, reason: "trial-rejected" };
  }
  checkCompiler(report, trial);
  if (report.status === "measured") {
    check(isDeepStrictEqual(report.verification, { vectorsChecked: vectors, outputsChecked: outputs, firstMismatch: null }), "native verification");
    return checkedDecision(report);
  }
  const verification = shape(report.verification, ["vectorsChecked", "outputsChecked", "firstMismatch", "mismatchingOutputs"], "native failure");
  const hit = shape(verification.firstMismatch, ["vector", "output", "expected", "reference", "dense", "sparse"], "first mismatch");
  check(verification.vectorsChecked === vectors && verification.outputsChecked === outputs
    && integer(hit.vector, 0, vectors - 1) && integer(hit.output, 0, width - 1)
    && integer(verification.mismatchingOutputs, 1, outputs - (hit.vector * width + hit.output))
    && [hit.dense, hit.sparse].every(v => integer(v, -2147483648, 2147483647)), "mismatch positions and outputs");
  const packet = JSON.parse(trial.packet.toString("utf8"));
  const golden = packet.expected[hit.vector][hit.output]; // Independently checked against exact arithmetic when the linked trial was reconstructed.
  check(hit.expected === golden && hit.reference === golden && (hit.dense !== golden || hit.sparse !== golden), "counterexample values");
  return { kernel: null, reason: "native-mismatch" };
}

export async function auditInt8LinearMeasurement(directory: string, checksum: string, trialDirectory: string) {
  const receipt = shape(decodeUniqueJson(await bytesAt(directory, "receipt.json", checksum, 4096), "measurement receipt"),
    ["schemaVersion", "method", "trialReceiptSha256", "reportSha256", "harnessSha256"], "measurement receipt");
  check(receipt.schemaVersion === 1 && (receipt.method === "int8-linear-measure@1" || receipt.method === "int8-linear-measure@2")
    && sha(receipt.trialReceiptSha256), "measurement method or trial digest");
  const version: Version = receipt.method === "int8-linear-measure@1" ? 1 : 2;
  const [data, harness, trial] = await Promise.all([
    bytesAt(directory, "report.json", receipt.reportSha256, 1024 * 1024),
    bytesAt(directory, "harness.c", receipt.harnessSha256, 32 * 1024),
    readVerifiedInt8Trial(trialDirectory, receipt.trialReceiptSha256),
  ]);
  const fields = ["schemaVersion", "method", "trialReceiptSha256", "host", "work", "status", "samples", "medianNs", "selection",
    "compiler", "artifacts", "verification"];
  if (version === 2) fields.push("calibration");
  const report = shape(decodeUniqueJson(data, "measurement report"), fields, "report fields");
  check(report.schemaVersion === 1 && report.method === receipt.method && report.trialReceiptSha256 === receipt.trialReceiptSha256
    && (report.status === "measured" || report.status === "failed"), "report identity or status");
  const host = shape(report.host, ["platform", "arch", "osRelease", "cpuModel", "node"], "recorded host");
  check(text(host.platform, 64) && text(host.arch, 64) && text(host.osRelease, 1024) && text(host.node, 128)
    && (host.cpuModel === null || text(host.cpuModel, 4096, true))
    && (trial.report.status === "failed" || ["darwin", "linux"].includes(host.platform)), "recorded host");
  if (report.status === "failed") check(isDeepStrictEqual(report.samples, []) && report.medianNs === null, "timings on failure");
  await checkPlan(version, report, trial, harness);
  const selection = verifyOutcome(report, trial);
  check(isDeepStrictEqual(selection, report.selection), "selection rule");
  return { status: "verified" as const, method: receipt.method, measurementReceiptSha256: checksum, trialReceiptSha256: receipt.trialReceiptSha256,
    measuredStatus: report.status, selection, timingEvidence: report.status === "measured" ? "recorded-on-host" as const : "none" as const,
    binaryEvidence: report.artifacts === null ? "none" as const : "digests-only" as const };
}
