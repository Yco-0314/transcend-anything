import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Analysis, Edge, Policy, SourceEvidence } from "./types.ts";

export type Analyze = (root: string, policy: Policy) => Promise<Analysis>;

type Suite = "development" | "holdout";
type EdgeFacts = Omit<Edge, "evidence">;
type UnknownFacts = { file: string; reason: string };

interface SourceExpectation {
  file: string;
  source: string;
  byteStart?: number;
  byteEnd?: number;
}

interface EvaluationCase {
  id: string;
  suite: Suite;
  directory: string;
  expected: (EdgeFacts & SourceExpectation)[];
  expectedUnknowns?: (UnknownFacts & SourceExpectation)[];
}

interface AssertionFailure {
  assertion: string;
  error: string;
}

export interface CaseResult {
  id: string;
  suite: Suite;
  inputSha256: string;
  sourceEvidenceId?: string;
  status: "passing" | "failing" | "invalid";
  pass: boolean;
  errors: string[];
  assertionFailures: AssertionFailure[];
}

export interface EvaluationReport {
  baseline: CaseResult[];
  candidate: CaseResult[];
  improvements: number;
  regressions: number;
  assertionRegressions: number;
  regressedAssertions: (AssertionFailure & Pick<CaseResult, "id" | "suite">)[];
  valid: boolean;
  eligible: boolean;
  casesSha256: string;
}

interface SourceFile {
  bytes: Buffer;
  sha256: string;
}

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

async function readInputs(directory: string): Promise<Map<string, SourceFile>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) =>
    relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"),
  ).sort();
  const sources = new Map<string, SourceFile>();
  for (const file of files) {
    const bytes = await readFile(join(directory, file));
    sources.set(file, { bytes, sha256: sha256(bytes) });
  }
  return sources;
}

function edgeKey({ kind, file, specifier, imported, exported }: EdgeFacts): string {
  return JSON.stringify({ kind, file, specifier, imported, exported });
}

function unknownKey({ file, reason }: UnknownFacts): string {
  return JSON.stringify({ file, reason });
}

function sameByteRange(evidence: SourceEvidence, expected: SourceExpectation): boolean {
  return evidence.byteStart === expected.byteStart && evidence.byteEnd === expected.byteEnd;
}

function sourceMismatch(
  { byteStart, byteEnd }: SourceEvidence,
  expected: SourceExpectation,
  bytes: Buffer,
): string | undefined {
  if (
    !Number.isSafeInteger(byteStart) || !Number.isSafeInteger(byteEnd)
    || byteStart < 0 || byteEnd < byteStart || byteEnd > bytes.length
    || !bytes.subarray(byteStart, byteEnd).equals(Buffer.from(expected.source))
  ) return "source slice";
  if (
    (expected.byteStart !== undefined && byteStart !== expected.byteStart)
    || (expected.byteEnd !== undefined && byteEnd !== expected.byteEnd)
  ) return "byte range";
  return undefined;
}

function evidenceFailures(
  evidence: SourceEvidence,
  expected: SourceExpectation,
  file: SourceFile | undefined,
  assertion: string,
): AssertionFailure[] {
  if (file === undefined) {
    const error = `Missing source file ${expected.file}`;
    return [{ assertion: `${assertion} digest`, error }, { assertion: `${assertion} source`, error }];
  }
  const failures: AssertionFailure[] = [];
  if (evidence.sha256 !== file.sha256) {
    failures.push({ assertion: `${assertion} digest`, error: `Evidence digest does not match for ${assertion}` });
  }
  const mismatch = sourceMismatch(evidence, expected, file.bytes);
  if (mismatch !== undefined) {
    failures.push({ assertion: `${assertion} source`, error: `Evidence ${mismatch} does not match for ${assertion}` });
  }
  return failures;
}

function checkObservations<Observation extends { evidence: SourceEvidence }, Expected extends SourceExpectation>(
  kind: "edge" | "unknown",
  observed: readonly Observation[],
  expected: readonly Expected[],
  factsKey: (value: Observation | Expected) => string,
  inputs: Map<string, SourceFile>,
): AssertionFailure[] {
  const remaining = new Map<string, Observation[]>();
  for (const observation of observed) {
    const key = factsKey(observation);
    const matches = remaining.get(key) ?? [];
    matches.push(observation);
    remaining.set(key, matches);
  }

  const expectedByKey = new Map<string, Expected[]>();
  const assertions = new Set<string>();
  const unmatched: { source: Expected; key: string; assertion: string }[] = [];
  const failures: AssertionFailure[] = [];
  // Reserve exact matches before using any observation to diagnose a partial match.
  // A ranged unknown takes precedence over one that can match the same text anywhere.
  const ordered = expected.toSorted((left, right) =>
    Number(right.byteStart !== undefined || right.byteEnd !== undefined)
    - Number(left.byteStart !== undefined || left.byteEnd !== undefined),
  );
  for (const source of ordered) {
    const key = factsKey(source);
    const sameFacts = expectedByKey.get(key) ?? [];
    sameFacts.push(source);
    expectedByKey.set(key, sameFacts);
  }

  for (const source of ordered) {
    const key = factsKey(source);
    const isRepeatedEdge = kind === "edge" && (expectedByKey.get(key)?.length ?? 0) > 1;
    const { byteStart, byteEnd } = source;
    if (isRepeatedEdge && (
      byteStart === undefined || byteEnd === undefined
      || !Number.isSafeInteger(byteStart) || !Number.isSafeInteger(byteEnd)
      || byteStart < 0 || byteEnd <= byteStart
    )) {
      throw new Error(`Ambiguous expected edge ${key}. Repeated edges require exact byte ranges.`);
    }
    // Keep legacy assertion IDs for single edges so recorded outcomes still replay.
    const location = kind === "unknown"
      ? ` ${JSON.stringify([source.source, byteStart, byteEnd])}`
      : isRepeatedEdge ? ` ${JSON.stringify([byteStart, byteEnd])}` : "";
    const assertion = `${kind} ${key}${location}`;
    if (assertions.has(assertion)) throw new Error(`Duplicate expected ${assertion}`);
    assertions.add(assertion);
    const matches = remaining.get(key) ?? [];
    const file = inputs.get(source.file);
    const verified = matches.findIndex(({ evidence }) => evidenceFailures(evidence, source, file, assertion).length === 0);
    if (verified === -1) unmatched.push({ source, key, assertion });
    else matches.splice(verified, 1);
  }

  for (const { source, key, assertion } of unmatched) {
    const matches = remaining.get(key) ?? [];
    const file = inputs.get(source.file);
    const sameFacts = expectedByKey.get(key) ?? [];
    const matchedIndex = matches.findIndex(({ evidence }) => {
      if (kind === "edge" && sameFacts.length > 1) return sameByteRange(evidence, source);
      if (source.byteStart !== undefined) return evidence.byteStart === source.byteStart;
      if (source.byteEnd !== undefined) return evidence.byteEnd === source.byteEnd;
      return file !== undefined && sourceMismatch(evidence, source, file.bytes) === undefined;
    });
    // With several same-fact expectations, preserve an observation at a different
    // offset for the expectation it actually names.
    const index = sameFacts.length === 1 ? Math.max(0, matchedIndex) : matchedIndex;
    const [match] = index < 0 ? [] : matches.splice(index, 1);
    if (match === undefined) {
      const error = `Missing ${assertion}`;
      for (const check of ["fact", "digest", "source"]) failures.push({ assertion: `${assertion} ${check}`, error });
    } else {
      failures.push(...evidenceFailures(match.evidence, source, file, assertion));
    }
  }

  for (const [key, matches] of remaining) {
    const matchingEdges = kind === "edge" ? expectedByKey.get(key) ?? [] : [];
    const occurrences = new Map<string, number>();
    for (const { evidence } of matches) {
      const matchingEdge = matchingEdges.length === 1 ? matchingEdges[0]
        : matchingEdges.find((expected) => sameByteRange(evidence, expected));
      const label = matchingEdge === undefined ? "Unexpected" : "Duplicate";
      const range = JSON.stringify([evidence.byteStart, evidence.byteEnd]);
      const count = (occurrences.get(range) ?? 0) + 1;
      occurrences.set(range, count);
      const assertion = `extra ${kind} ${key} ${range} occurrence ${count}`;
      failures.push({ assertion, error: `${label} ${kind} ${key}` });
      if (matchingEdge !== undefined) {
        failures.push(...evidenceFailures(evidence, matchingEdge, inputs.get(matchingEdge.file), assertion));
      }
    }
  }
  return failures;
}

export async function evaluate(
  root: string,
  analyze: Analyze,
  baseline: Policy,
  candidate: Policy,
  onlySuite?: Suite,
  analyzeCandidate: Analyze = analyze,
): Promise<EvaluationReport> {
  const manifest = await readFile(join(root, "cases.json"));
  const cases = JSON.parse(manifest.toString("utf8")) as EvaluationCase[];
  const baselineResults: CaseResult[] = [];
  const candidateResults: CaseResult[] = [];
  const regressedAssertions: EvaluationReport["regressedAssertions"] = [];
  let improvements = 0;
  let regressions = 0;
  let valid = true;

  for (const { id, suite, directory, expected, expectedUnknowns } of cases) {
    if (onlySuite !== undefined && suite !== onlySuite) continue;
    const path = join(root, directory);
    const inputs = await readInputs(path);
    const inputSha256 = sha256(JSON.stringify(
      [...inputs].map(([file, source]) => [file, source.sha256]),
    ));
    async function score(analyzeSide: Analyze, policy: Policy): Promise<CaseResult> {
      try {
        const analysis = await analyzeSide(path, { ...policy });
        const assertionFailures = checkObservations("edge", analysis.edges, expected, edgeKey, inputs);
        if (expectedUnknowns !== undefined) {
          assertionFailures.push(...checkObservations("unknown", analysis.unknowns ?? [], expectedUnknowns, unknownKey, inputs));
        }
        const errors = [...new Set(assertionFailures.map(({ error }) => error))];
        const pass = errors.length === 0;
        return {
          id,
          suite,
          inputSha256,
          ...(analysis.sourceEvidenceId === undefined
            ? {}
            : { sourceEvidenceId: analysis.sourceEvidenceId }),
          status: pass ? "passing" : "failing",
          pass,
          errors,
          assertionFailures,
        };
      } catch (cause) {
        return {
          id,
          suite,
          inputSha256,
          status: "invalid",
          pass: false,
          errors: [`Analysis failed: ${cause instanceof Error ? cause.message : String(cause)}`],
          assertionFailures: [],
        };
      }
    }

    const before = await score(analyze, baseline);
    const after = await score(analyzeCandidate, candidate);
    baselineResults.push(before);
    candidateResults.push(after);
    if (before.status === "invalid" || after.status === "invalid") {
      valid = false;
      continue;
    }
    if (!before.pass && after.pass) improvements += 1;
    if (before.pass && !after.pass) regressions += 1;
    const previousFailures = new Set(before.assertionFailures.map(({ assertion }) => assertion));
    for (const failure of after.assertionFailures) {
      if (!previousFailures.has(failure.assertion)) regressedAssertions.push({ id, suite, ...failure });
    }
  }

  return {
    baseline: baselineResults,
    candidate: candidateResults,
    improvements,
    regressions,
    assertionRegressions: regressedAssertions.length,
    regressedAssertions,
    valid,
    eligible: valid && improvements > 0 && regressions === 0 && regressedAssertions.length === 0,
    casesSha256: sha256(manifest),
  };
}
