import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createAnalyzer } from "./analyze.ts";
import { evaluate } from "./evaluate.ts";
import { readPolicy } from "./policy.ts";
import { projectObservations } from "./project-observations.ts";
import { readReleaseRuntime, releaseRuntimeDigest } from "./release-runtime.ts";
import type { Analysis, Edge, EvidenceFacts } from "./types.ts";

const execute = promisify(execFile);
const commandBudget = { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 } as const;
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const filePath = (root: string, file: string) => relative(root, file).split(sep).join("/");

interface TrialOptions {
  fixtures?: string;
  runs?: string;
  policy?: string;
  repetitions?: number;
}

async function writeJson(path: string, value: unknown) {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path, content);
  return sha256(content);
}

async function digestSnapshot(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  const files = entries.filter((entry) => !entry.isDirectory()).map((entry) => {
    if (!entry.isFile()) throw new Error("Engine trial fixtures must contain regular files and directories.");
    return filePath(directory, join(entry.parentPath, entry.name));
  }).sort();
  const inputs = await Promise.all(files.map(async (file) => [file, sha256(await readFile(join(directory, file)))]));
  return sha256(JSON.stringify(inputs));
}

async function workerFacts(worker: string, directory: string): Promise<EvidenceFacts> {
  const { stdout } = await execute(worker, [directory], commandBudget).catch((cause: unknown) => {
    const message = cause instanceof Error && "stderr" in cause && typeof cause.stderr === "string"
      ? cause.stderr.trim()
      : String(cause);
    throw new Error(`Candidate extraction failed: ${message || String(cause)}`, { cause });
  });
  const facts = JSON.parse(stdout) as EvidenceFacts;
  if (!facts || typeof facts.provider !== "string" || !/^ev_[0-9a-f]{64}$/.test(facts.sourceEvidenceId)
    || !Array.isArray(facts.links)) {
    throw new Error("Candidate returned invalid evidence facts.");
  }
  return facts;
}

// Score all facts in this trial's contract independently of the configured projection.
function allObservations(facts: EvidenceFacts): Analysis {
  const edges: Edge[] = [];
  const unknowns: NonNullable<Analysis["unknowns"]> = [];
  for (const { kind, file, specifier, imported, exported, evidence } of facts.links) {
    if (typeof file !== "string" || !file || !evidence || !/^[0-9a-f]{64}$/.test(evidence.sha256)
      || !Number.isSafeInteger(evidence.byteStart) || !Number.isSafeInteger(evidence.byteEnd)
      || evidence.byteStart < 0 || evidence.byteStart >= evidence.byteEnd) {
      throw new Error("Invalid source evidence in extractor output.");
    }
    if (kind === "dynamic-import" && imported === null && exported === null) {
      if (specifier === null) unknowns.push({ file, reason: "dynamic-import-target", evidence });
      else if (typeof specifier === "string") edges.push({ kind, file, specifier, imported: null, exported: null, evidence });
      else throw new Error("Invalid dynamic import target in extractor output.");
    } else if ((kind === "import" || kind === "named-reexport") && typeof specifier === "string"
      && typeof imported === "string" && (exported === null || typeof exported === "string")) {
      edges.push({ kind, file, specifier, imported, exported, evidence });
    } else {
      throw new Error("Invalid link in extractor output.");
    }
  }
  return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
}

function comparisonKey({ edges, unknowns }: Analysis): string {
  const edgeKeys = edges.map(({ kind, file, specifier, imported, exported, evidence }) =>
    JSON.stringify([kind, file, specifier, imported, exported, evidence.sha256, evidence.byteStart, evidence.byteEnd])).sort();
  const unknownKeys = (unknowns ?? []).map(({ file, reason, evidence }) =>
    JSON.stringify([file, reason, evidence.sha256, evidence.byteStart, evidence.byteEnd])).sort();
  return JSON.stringify([edgeKeys, unknownKeys]);
}

function performanceSummary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((sum, ms) => sum + ms, 0);
  return {
    startedProcesses: samples.length,
    totalMs,
    p50Ms: sorted[Math.ceil(0.50 * sorted.length) - 1] ?? null,
    p95Ms: sorted[Math.ceil(0.95 * sorted.length) - 1] ?? null,
    sequentialCasesPerSecond: totalMs ? 1000 * samples.length / totalMs : null,
  };
}

async function rss(command: string, args: string[]) {
  const timing = process.platform === "darwin" ? ["-lp"] : process.platform === "linux" ? ["-v"] : null;
  if (!timing) return { bytes: null, method: "unavailable on this platform" };
  try {
    const { stderr } = await execute("/usr/bin/time", [...timing, command, ...args], {
      ...commandBudget, env: { ...process.env, LC_ALL: "C" },
    });
    const match = process.platform === "darwin" ? stderr.match(/(\d+)\s+maximum resident set size/i)
      : stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/i);
    if (match) return { bytes: Number(match[1]) * (process.platform === "linux" ? 1024 : 1),
      method: "/usr/bin/time maximum resident set size for one command" };
  } catch {
    return { bytes: null, method: "/usr/bin/time unavailable or command instrumentation failed" };
  }
  return { bytes: null, method: "/usr/bin/time did not report maximum RSS" };
}

async function syntaxResult(observe: (path: string) => Promise<EvidenceFacts>, path: string) {
  try {
    await observe(path);
    return { rejected: false, diagnostic: null };
  } catch (cause) {
    const diagnostic = cause instanceof Error ? cause.message : String(cause);
    return { rejected: /\b[1-9]\d* parse failures\b|\bparse error\b/i.test(diagnostic), diagnostic };
  }
}

export async function runEngineTrial(project: string, workerPath: string, options: TrialOptions = {}) {
  const repetitions = options.repetitions ?? 2;
  if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error("Engine trial repetitions must be a positive integer.");
  const source = resolve(options.fixtures ?? join(project, "fixtures"));
  const runs = resolve(options.runs ?? join(project, "runs"));
  const runRelativeToSource = relative(source, runs);
  if (runRelativeToSource === "" || (runRelativeToSource !== ".." && !runRelativeToSource.startsWith(`..${sep}`) && !isAbsolute(runRelativeToSource))) {
    throw new Error("Engine trial archives must be outside the fixture directory.");
  }
  const policy = await readPolicy(options.policy ?? join(project, "policy.json"));
  const artifact = await readFile(resolve(workerPath));
  const workerSha256 = sha256(artifact);
  const projectorExtension = extname(fileURLToPath(import.meta.url));
  const projectorLocation = new URL(`./project-observations${projectorExtension}`, import.meta.url);
  const projector = await readFile(projectorLocation);
  const projectorSha256 = sha256(projector);
  const releaseRuntime = await readReleaseRuntime();
  const runtimeSha256 = releaseRuntimeDigest(releaseRuntime);
  const sourceSha256 = await digestSnapshot(source);

  await mkdir(runs, { recursive: true });
  const runDirectory = await mkdtemp(join(runs, "engine-trial-"));
  const fixtures = join(runDirectory, "fixtures");
  await cp(source, fixtures, { recursive: true });
  if (await digestSnapshot(fixtures) !== sourceSha256) throw new Error("Fixtures changed during the trial snapshot.");
  const worker = join(runDirectory, process.platform === "win32" ? "worker.exe" : "worker");
  await Promise.all([
    writeFile(worker, artifact, { mode: 0o700 }),
    writeFile(join(runDirectory, `projector${projectorExtension}`), projector),
    writeJson(join(runDirectory, "policy.json"), policy),
  ]);

  const manifests = await Promise.all(["cases.json", "code-cases.json", "engine-cases.json"].map(async (name) => {
    const manifest = JSON.parse(await readFile(join(fixtures, name), "utf8"));
    if (!Array.isArray(manifest)) throw new Error(`Invalid fixture manifest ${name}.`);
    return manifest as { directory: string }[];
  }));
  const cases = manifests.flat();
  if (cases.length === 0) throw new Error("Engine trial requires at least one case.");
  const paths = cases.map(({ directory }) => {
    const path = resolve(fixtures, directory);
    const relativePath = filePath(fixtures, path);
    if (relativePath === "" || relativePath === ".." || relativePath.startsWith("../") || isAbsolute(relativePath)) {
      throw new Error("Engine trial case is outside the fixture snapshot.");
    }
    return path;
  });
  await writeJson(join(fixtures, "cases.json"), cases);
  const snapshotSha256 = await digestSnapshot(fixtures);

  const baseline = { observe: (path: string) => createAnalyzer().observe(path), timings: [] as number[],
    records: new Map<string, { facts: EvidenceFacts; projection: Analysis; all: Analysis }>() };
  const candidate = { observe: (path: string) => workerFacts(worker, path), timings: [] as number[],
    records: new Map<string, { facts: EvidenceFacts; projection: Analysis; all: Analysis }>() };
  let reproducible = true;
  async function measure(arm: typeof baseline, path: string) {
    const started = performance.now();
    const facts = await arm.observe(path);
    arm.timings.push(performance.now() - started);
    const all = allObservations(facts);
    const projection = projectObservations(facts, policy);
    const relativePath = filePath(fixtures, path);
    const previous = arm.records.get(relativePath);
    if (previous === undefined) arm.records.set(relativePath, { facts, projection, all });
    else if (previous.facts.sourceEvidenceId !== facts.sourceEvidenceId || comparisonKey(previous.all) !== comparisonKey(all)) {
      reproducible = false;
    }
    return all;
  }

  const { eligible: _improvementRequired, ...evaluation } = await evaluate(fixtures,
    (path) => measure(baseline, path), policy, policy, undefined, (path) => measure(candidate, path));
  if (evaluation.valid) {
    for (let repetition = 1; repetition < repetitions; repetition += 1) {
      const arms = repetition % 2 === 0 ? [baseline, candidate] : [candidate, baseline];
      for (const path of paths) {
        for (const arm of arms) await measure(arm, path);
      }
    }
  }

  const syntaxCase = join(fixtures, "engine", "syntax-error");
  const badBaseline = await syntaxResult(baseline.observe, syntaxCase);
  const badCandidate = await syntaxResult(candidate.observe, syntaxCase);
  const failureChecks = [{ id: "syntax-error", baseline: badBaseline, candidate: badCandidate,
    matched: badBaseline.rejected && badCandidate.rejected }];
  const projectedMatch = baseline.records.size === paths.length && candidate.records.size === paths.length
    && [...baseline.records].every(([path, { projection }]) => {
      const counterpart = candidate.records.get(path);
      return counterpart !== undefined && comparisonKey(projection) === comparisonKey(counterpart.projection);
    });

  const observer = new URL("./analyze" + projectorExtension, import.meta.url);
  const baselineRss = await rss(process.execPath, ["--input-type=module", "-e",
    "const {createAnalyzer}=await import(process.argv[1]); await createAnalyzer().observe(process.argv[2]);", observer.href, paths[0]]);
  const candidateRss = await rss(worker, [paths[0]]);
  if (await digestSnapshot(fixtures) !== snapshotSha256 || sha256(await readFile(worker)) !== workerSha256
    || sha256(await readFile(projectorLocation)) !== projectorSha256
    || releaseRuntimeDigest(await readReleaseRuntime()) !== runtimeSha256) {
    throw new Error("The fixture snapshot, worker, projector, or baseline runtime changed during the trial.");
  }

  const [baselineEvidenceSha256, candidateEvidenceSha256] = await Promise.all([
    writeJson(join(runDirectory, "baseline-evidence.json"), Object.fromEntries(baseline.records)),
    writeJson(join(runDirectory, "candidate-evidence.json"), Object.fromEntries(candidate.records)),
  ]);
  const status = evaluation.valid && evaluation.baseline.every((item) => item.pass) && evaluation.candidate.every((item) => item.pass)
    && failureChecks.every((check) => check.matched) && projectedMatch && reproducible ? "matched" : "mismatch";
  const report = {
    status,
    runDirectory,
    fixtureSha256: snapshotSha256,
    projectorSha256,
    policy,
    repetitions,
    evaluation,
    failureChecks,
    projectedMatch,
    reproducible,
    measurement: { platform: process.platform, architecture: process.arch, node: process.version,
      timing: "Built-in observation is in-process and the supplied worker is a new subprocess per case. Timings include extraction and decoding.",
      memoryCase: filePath(fixtures, paths[0]) },
    baseline: { runtime: releaseRuntime, runtimeSha256, evidenceSha256: baselineEvidenceSha256, timingsMs: baseline.timings,
      performance: performanceSummary(baseline.timings), peakRss: baselineRss },
    candidate: { workerSha256, evidenceSha256: candidateEvidenceSha256, timingsMs: candidate.timings,
      performance: performanceSummary(candidate.timings), peakRss: candidateRss },
  };
  await writeJson(join(runDirectory, "report.json"), report);
  return report;
}
