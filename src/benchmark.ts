import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { createAnalyzer, decodeReaEvidence, decodeTaEvidence } from "./analyze.ts";
import { scoreAnswer, scoreProjection, type BenchmarkCase } from "./benchmark-score.ts";
import { readCodeProjectors, sameCodeRevisions, type CodeProjectors, type CodeRevisions } from "./code-projectors.ts";
import { readPolicy } from "./policy.ts";
import type { IncumbentPair } from "./promotion-policy.ts";
import type { Analysis, Policy } from "./types.ts";

const roles = ["raw", "projected"] as const;
type Role = (typeof roles)[number];
const benchmarkSchemaVersion = 2;
type Arm = Role | "rea" | "ta";

export function benchmarkArmNames(schemaVersion: unknown): Record<Role, Arm> {
  if (schemaVersion === undefined) return { raw: "rea", projected: "ta" };
  if (schemaVersion === benchmarkSchemaVersion) return { raw: "raw", projected: "projected" };
  throw new Error("Unsupported benchmark schema version.");
}

type Score = Awaited<ReturnType<typeof scoreAnswer>>;

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const instructions = `You have one evidence file and may read it once, optionally parsing or filtering it in that read. Do not inspect other files or run the application.
Report all named re-exports and dynamic import calls in entry.js. Include unresolved dynamic import targets. Omit ordinary static imports and dependencies in other files.
Return only a JSON object with a claims array. Each claim has kind, file, specifier, imported, exported, and evidence. Use kind "named-reexport" for named re-exports, "dynamic-import" for dynamic imports with known specifiers, and "unknown" for unresolved dynamic imports. Use null for missing fields and for the imported/exported fields of dynamic imports. Count the same source occurrence once.
For each claim, evidence has sha256 and either {byteStart,byteEnd} (UTF-8 byte offsets, exclusive end) or {startLine,startColumn,endLine,endColumn} (1-based lines, 0-based UTF-16 columns, exclusive end). Use the actual source location and source-file SHA-256 from the evidence. Preserve each complete source occurrence.`;

interface Packet {
  sha256: string;
  bytes: number;
}

interface Pair {
  id: string;
  sourceEvidenceId: string;
  sourceDigests: Record<string, string>;
  inputs: Partial<Record<Arm, Packet>>;
  incumbentInput?: Packet;
}

export interface BenchmarkIncumbent {
  releaseId: string;
  commit: string;
  projectorSha256: string;
  policySha256: string;
}

interface IncumbentVerification {
  project: string;
  incumbent: BenchmarkIncumbent;
  code: CodeRevisions;
  projectors: CodeProjectors;
}

interface IncumbentResult extends IncumbentPair {
  sourceEvidenceId: string;
  incumbentInputSha256: string;
  candidateInputSha256: string;
}

interface BenchmarkProtocol {
  schemaVersion?: typeof benchmarkSchemaVersion;
  suite?: string;
  code: CodeRevisions;
  provider: string;
  nodeVersion: string;
  policySha256: string;
  casesSha256: string;
  instructionsSha256: string;
  toolReadsPerTask: number;
  pairs: Pair[];
  incumbent?: BenchmarkIncumbent;
}

const suitePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const historicalProviderPattern = /^rea-agents@(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export async function currentBenchmarkIncumbent(project: string, code: CodeRevisions, policySha256: string) {
  const { releaseStatus } = await import("./release.ts");
  const active = await releaseStatus(project);
  if (active.status !== "active" || active.provenance.kind !== "promotion") return undefined;
  if (active.runtimeStatus !== "compatible") {
    throw new Error("Requalify the active TA release for the installed runtime before benchmarking a successor.");
  }
  const commit = active.provenance.code.candidateCommit;
  if (commit !== code.baselineCommit || active.projectorSha256 !== code.baselineSourceSha256) {
    throw new Error("The code-trial baseline does not match the active TA release.");
  }
  if (active.policySha256 !== policySha256) {
    throw new Error("The code-trial policy does not match the active TA release.");
  }
  if (active.projectorSha256 === code.candidateSourceSha256) {
    throw new Error("The candidate projector is already active.");
  }
  return { releaseId: active.releaseId, commit, projectorSha256: active.projectorSha256, policySha256 };
}

async function casesAt(directory: string) {
  const manifest = await readFile(join(directory, "cases.json"), "utf8");
  const cases = JSON.parse(manifest) as BenchmarkCase[];
  if (!Array.isArray(cases) || cases.length === 0) throw new Error("Benchmark must contain cases.");
  const ids = new Set<string>();
  for (const task of cases) {
    if (!/^[a-z0-9-]+$/.test(task.id) || task.directory !== task.id || ids.has(task.id)
      || !Array.isArray(task.expected) || task.expected.length === 0
      || !task.expected.every((claim) => claim.file === "entry.js")) {
      throw new Error("Invalid benchmark case manifest.");
    }
    ids.add(task.id);
  }
  return { cases, casesSha256: sha256(manifest) };
}

async function sourceDigests(directory: string, task: BenchmarkCase): Promise<Record<string, string>> {
  const files = [...new Set(task.expected.map(({ file }) => file))].sort();
  const contents = await Promise.all(files.map(async (file) =>
    [file, sha256(await readFile(join(directory, file)))] as const,
  ));
  return Object.fromEntries(contents);
}

export async function prepareBenchmark(project: string, trialDirectory: string, suite = "javascript") {
  if (!suitePattern.test(suite)) throw new Error("Invalid benchmark suite name.");
  const report = JSON.parse(await readFile(join(trialDirectory, "report.json"), "utf8")) as {
    status?: string;
    code?: CodeRevisions;
    candidatePolicySha256?: string;
  };
  if (report.status !== "eligible" || report.code === undefined) {
    throw new Error("Benchmark requires an eligible code-trial archive.");
  }
  const policy = await readPolicy(join(trialDirectory, "candidate.json"));
  const policySha256 = sha256(json(policy));
  if (policySha256 !== report.candidatePolicySha256) {
    throw new Error("Benchmark policy differs from the code-trial archive.");
  }
  const incumbent = await currentBenchmarkIncumbent(project, report.code, policySha256);
  const projectors = await readCodeProjectors(trialDirectory, report.code);

  const runDirectory = join(project, "runs", `benchmark-${randomUUID()}`);
  const corpus = join(runDirectory, "corpus");
  const evidenceDirectory = join(runDirectory, "evidence");
  await mkdir(evidenceDirectory, { recursive: true });
  await cp(join(project, "benchmarks", suite), corpus, { recursive: true });
  const { cases, casesSha256 } = await casesAt(corpus);
  const analyzer = createAnalyzer(evidenceDirectory);
  const pairs: Pair[] = [];
  let provider = "";

  for (const task of cases) {
    const fixture = join(corpus, task.directory);
    const facts = await analyzer.observe(fixture);
    provider = facts.provider;
    const projected = json(await projectors.candidate(facts, policy));
    const raw = await readFile(join(evidenceDirectory, `${facts.sourceEvidenceId}.json`));
    const contents = { raw, projected };
    const incumbentPacket = incumbent === undefined ? undefined : json(await projectors.baseline(facts, policy));
    const inputs = join(runDirectory, "inputs", task.id);
    await Promise.all([
      mkdir(inputs, { recursive: true }),
      mkdir(join(runDirectory, "answers", task.id), { recursive: true }),
    ]);
    await Promise.all(roles.map((role) => writeFile(join(inputs, `${role}.json`), contents[role])));
    if (incumbentPacket !== undefined) await writeFile(join(inputs, "incumbent.json"), incumbentPacket);
    pairs.push({
      id: task.id,
      sourceEvidenceId: facts.sourceEvidenceId,
      sourceDigests: await sourceDigests(fixture, task),
      inputs: { raw: packetIdentity(raw), projected: packetIdentity(projected) },
      ...(incumbentPacket === undefined ? {} : { incumbentInput: packetIdentity(incumbentPacket) }),
    });
  }

  const protocol: BenchmarkProtocol = {
    schemaVersion: benchmarkSchemaVersion,
    suite,
    code: report.code,
    provider,
    nodeVersion: process.version,
    policySha256,
    casesSha256,
    instructionsSha256: sha256(instructions),
    toolReadsPerTask: 1,
    pairs,
    ...(incumbent === undefined ? {} : { incumbent }),
  };
  await Promise.all([
    writeFile(join(runDirectory, "protocol.json"), json(protocol)),
    writeFile(join(runDirectory, "instructions.txt"), instructions),
    writeFile(join(runDirectory, "policy.json"), json(policy)),
  ]);

  return {
    status: "prepared", schemaVersion: benchmarkSchemaVersion, runDirectory, suite, extraction: analyzer.metrics,
    tasks: pairs.map(({ id }) => ({
      id,
      inputs: {
        raw: join(runDirectory, "inputs", id, "raw.json"),
        projected: join(runDirectory, "inputs", id, "projected.json"),
      },
    })),
    ...(incumbent === undefined ? {} : { incumbent }),
  };
}

function packetIdentity(packet: string | Buffer): Packet {
  return { sha256: sha256(packet), bytes: Buffer.byteLength(packet) };
}

async function readPacket(directory: string, task: string, arm: Arm | "incumbent", identity?: Packet) {
  if (identity === undefined) throw new Error(`Benchmark input identity is missing: ${task}/${arm}.`);
  const packet = await readFile(join(directory, "inputs", task, `${arm}.json`));
  if (sha256(packet) !== identity.sha256 || packet.length !== identity.bytes) {
    throw new Error(`Benchmark input changed after preparation: ${task}/${arm}.`);
  }
  return packet;
}

export async function scoreBenchmark(directory: string, persistReport = true, verification?: IncumbentVerification) {
  const runDirectory = resolve(directory);
  const corpus = join(runDirectory, "corpus");
  const [rawProtocol, taskInstructions, policy, cases] = await Promise.all([
    readFile(join(runDirectory, "protocol.json"), "utf8"),
    readFile(join(runDirectory, "instructions.txt")),
    readPolicy(join(runDirectory, "policy.json")),
    casesAt(corpus),
  ]);
  const protocol = JSON.parse(rawProtocol) as BenchmarkProtocol;
  const arms = benchmarkArmNames(protocol.schemaVersion);
  if (cases.casesSha256 !== protocol.casesSha256 || sha256(taskInstructions) !== protocol.instructionsSha256
    || sha256(json(policy)) !== protocol.policySha256) {
    throw new Error("Benchmark instructions, policy, or case manifest changed after preparation.");
  }
  if (protocol.incumbent !== undefined && (typeof protocol.provider !== "string" || !(protocol.provider === "ta-javascript@1" || historicalProviderPattern.test(protocol.provider)))) {
    throw new Error("Managed benchmark does not identify a versioned observation provider.");
  }

  let trustedCorpus: string | undefined;
  if (verification !== undefined) {
    if (!isDeepStrictEqual(protocol.incumbent, verification.incumbent)) {
      throw new Error("Benchmark must be prepared for the current active TA release.");
    }
    if (!sameCodeRevisions(verification.code, protocol.code)
      || protocol.policySha256 !== verification.incumbent.policySha256) {
      throw new Error("Benchmark candidate or policy does not match the source-code trial.");
    }
    if (!protocol.suite || !suitePattern.test(protocol.suite)) throw new Error("Invalid benchmark suite name.");
    trustedCorpus = join(verification.project, "benchmarks", protocol.suite);
    if ((await casesAt(trustedCorpus)).casesSha256 !== cases.casesSha256
      || protocol.instructionsSha256 !== sha256(instructions)) {
      throw new Error("Benchmark expectations or instructions differ from the trusted suite.");
    }
  }

  const totals = () => ({ passed: 0, expected: 0, reported: 0, correct: 0, verified: 0, unexpected: 0, inputBytes: 0 });
  const summary = { raw: totals(), projected: totals() };
  const results: {
    id: string;
    arm: Arm;
    score: Score;
    answerValid: boolean;
    answerSha256: string;
    inputSha256: string;
    inputBytes: number;
    sourceSha256: string;
  }[] = [];
  const incumbentResults: IncumbentResult[] = [];

  for (const task of cases.cases) {
    const pair = protocol.pairs.find(({ id }) => id === task.id);
    const fixture = join(corpus, task.directory);
    if (pair === undefined || JSON.stringify(await sourceDigests(fixture, task)) !== JSON.stringify(pair.sourceDigests)) {
      throw new Error(`Benchmark source changed after preparation: ${task.id}.`);
    }
    if (trustedCorpus !== undefined && !isDeepStrictEqual(
      await sourceDigests(join(trustedCorpus, task.directory), task), pair.sourceDigests,
    )) {
      throw new Error(`Benchmark source differs from the trusted suite: ${task.id}.`);
    }
    const packets = {
      raw: await readPacket(runDirectory, task.id, arms.raw, pair.inputs[arms.raw]),
      projected: await readPacket(runDirectory, task.id, arms.projected, pair.inputs[arms.projected]),
    };
    for (const role of roles) {
      const arm = arms[role];
      const packet = packets[role];
      const evidence = JSON.parse(packet.toString("utf8"));
      const evidenceId = role === "raw" ? (evidence.facts?.sourceEvidenceId ?? evidence.evidence_id) : evidence.sourceEvidenceId;
      if (!/^ev_[a-f0-9]{64}$/.test(pair.sourceEvidenceId) || evidenceId !== pair.sourceEvidenceId) {
        throw new Error(`Benchmark input does not match the shared observation: ${task.id}/${arm}.`);
      }
      const answer = await readFile(join(runDirectory, "answers", task.id, `${arm}.json`), "utf8");
      let parsed: unknown;
      let invalidJson = false;
      try {
        parsed = JSON.parse(answer);
      } catch {
        invalidJson = true;
      }
      const answerValid = typeof parsed === "object" && parsed !== null
        && "claims" in parsed && Array.isArray(parsed.claims);
      const score = await scoreAnswer(fixture, task, parsed);
      if (invalidJson) score.errors.unshift("Answer is not valid JSON.");
      const total = summary[role];
      total.passed += Number(score.passed);
      total.expected += score.expected;
      total.reported += score.reported;
      total.correct += score.correct;
      total.verified += score.verified;
      total.unexpected += score.unexpected;
      total.inputBytes += packet.length;
      results.push({
        id: task.id, arm, score, answerValid, answerSha256: sha256(answer),
        inputSha256: pair.inputs[arm].sha256, inputBytes: packet.length,
        sourceSha256: pair.sourceDigests["entry.js"],
      });
    }
    if (protocol.incumbent !== undefined) {
      incumbentResults.push(await scoreIncumbent(
        runDirectory, fixture, task, pair, packets, policy, protocol.provider, verification?.projectors,
      ));
    }
  }

  const report = {
    status: "scored",
    ...(protocol.schemaVersion === undefined ? {} : { schemaVersion: protocol.schemaVersion }),
    runDirectory, suite: protocol.suite ?? "javascript",
    code: protocol.code, policySha256: protocol.policySha256, protocolSha256: sha256(rawProtocol),
    tasks: cases.cases.length,
    arms: protocol.schemaVersion === undefined ? { rea: summary.raw, ta: summary.projected } : summary,
    results,
    ...(protocol.incumbent === undefined ? {} : {
      incumbent: { release: protocol.incumbent, results: incumbentResults },
    }),
  };
  if (persistReport) await writeFile(join(runDirectory, "report.json"), json(report));
  return report;
}

async function scoreIncumbent(
  runDirectory: string, fixture: string, task: BenchmarkCase, pair: Pair,
  packets: Record<Role, Buffer>, policy: Policy, provider: string, projectors?: CodeProjectors,
): Promise<IncumbentResult> {
  const incumbentPacket = await readPacket(runDirectory, task.id, "incumbent", pair.incumbentInput);
  const incumbent = JSON.parse(incumbentPacket.toString("utf8")) as Analysis;
  const candidatePacket = JSON.parse(packets.projected.toString("utf8")) as Analysis;
  if (incumbent.sourceEvidenceId !== pair.sourceEvidenceId) {
    throw new Error(`Incumbent input does not match the shared observation: ${task.id}.`);
  }
  if (incumbent.provider !== provider || candidatePacket.provider !== provider) {
    throw new Error(`Benchmark TA packets do not match the archived observation provider: ${task.id}.`);
  }
  if (projectors !== undefined) {
    const retained = await readFile(join(runDirectory, "evidence", `${pair.sourceEvidenceId}.json`));
    if (!retained.equals(packets.raw)) {
      throw new Error(`Retained evidence differs from the raw benchmark packet: ${task.id}.`);
    }
    const raw = retained.toString("utf8");
    const facts = provider === "ta-javascript@1" ? await decodeTaEvidence(fixture, raw) : await decodeReaEvidence(fixture, raw, provider);
    const [baseline, candidate] = await Promise.all([
      projectors.baseline(facts, policy), projectors.candidate(facts, policy),
    ]);
    if (json(baseline) !== incumbentPacket.toString("utf8") || json(candidate) !== packets.projected.toString("utf8")) {
      throw new Error(`Benchmark TA packets do not replay from the retained evidence: ${task.id}.`);
    }
  }
  return {
    id: task.id, sourceEvidenceId: pair.sourceEvidenceId,
    incumbent: await scoreProjection(fixture, task, incumbent),
    candidate: await scoreProjection(fixture, task, candidatePacket),
    incumbentInputBytes: incumbentPacket.length, candidateInputBytes: packets.projected.length,
    incumbentInputSha256: sha256(incumbentPacket), candidateInputSha256: sha256(packets.projected),
  };
}
