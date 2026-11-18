import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Analysis } from "./types.ts";

interface ClaimFacts {
  kind: "named-reexport" | "dynamic-import" | "unknown";
  file: string;
  specifier: string | null;
  imported: string | null;
  exported: string | null;
}

interface ByteRange {
  byteStart: number;
  byteEnd: number;
}

export type ExpectedClaim = ClaimFacts & ByteRange;

export interface BenchmarkCase {
  id: string;
  directory: string;
  expected: ExpectedClaim[];
}

export interface BenchmarkScore {
  expected: number;
  reported: number;
  correct: number;
  verified: number;
  unexpected: number;
  passed: boolean;
  errors: string[];
}

interface SourceLine {
  text: string;
  byteStart: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): value is string | null {
  return typeof value === "string" || value === null;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function claimFacts(value: unknown): ClaimFacts | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, file, specifier, imported, exported } = value;
  if (
    (kind !== "named-reexport" && kind !== "dynamic-import" && kind !== "unknown")
    || typeof file !== "string" || !file
    || !stringOrNull(specifier) || !stringOrNull(imported) || !stringOrNull(exported)
  ) return undefined;
  return { kind, file, specifier, imported, exported };
}

function factsKey({ kind, file, specifier, imported, exported }: ClaimFacts): string {
  return JSON.stringify([kind, file, specifier, imported, exported]);
}

async function readSource(directory: string, file: string) {
  const bytes = await readFile(join(directory, file));
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const lines: SourceLine[] = [];
  let textStart = 0;
  let byteStart = 0;
  for (const newline of text.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) {
    lines.push({ text: text.slice(textStart, newline.index), byteStart });
    const next = newline.index + newline[0].length;
    byteStart += Buffer.byteLength(text.slice(textStart, next));
    textStart = next;
  }
  lines.push({ text: text.slice(textStart), byteStart });
  return { lines, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

type Source = Awaited<ReturnType<typeof readSource>>;

function position(lines: SourceLine[], line: unknown, column: unknown): number | undefined {
  if (!integer(line) || !integer(column)) return undefined;
  const source = lines[line - 1];
  if (source === undefined || column > source.text.length) return undefined;
  const next = source.text.charCodeAt(column);
  if (next >= 0xdc00 && next <= 0xdfff) return undefined;
  return source.byteStart + Buffer.byteLength(source.text.slice(0, column));
}

function coordinates(value: Record<string, unknown>, source: Source): ByteRange | undefined {
  const hasBytes = "byteStart" in value || "byteEnd" in value;
  const hasLines = ["startLine", "startColumn", "endLine", "endColumn"].some((key) => key in value);
  if (hasBytes === hasLines) return undefined;
  const byteStart = hasBytes ? value.byteStart : position(source.lines, value.startLine, value.startColumn);
  const byteEnd = hasBytes ? value.byteEnd : position(source.lines, value.endLine, value.endColumn);
  if (!integer(byteStart) || !integer(byteEnd) || byteEnd <= byteStart || byteEnd > source.size) return undefined;
  return { byteStart, byteEnd };
}

function sameRange(expected: ByteRange, reported: ByteRange | undefined): boolean {
  return reported !== undefined && expected.byteStart === reported.byteStart && expected.byteEnd === reported.byteEnd;
}

function evidenceIssue(
  expected: ExpectedClaim,
  evidence: Record<string, unknown> | undefined,
  range: ByteRange | undefined,
  source: Source,
): string | undefined {
  if (evidence === undefined) return "Missing evidence";
  if (evidence.sha256 === undefined) return "Missing evidence SHA-256";
  if (typeof evidence.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(evidence.sha256)) return "Invalid evidence SHA-256";
  if (evidence.sha256 !== source.sha256) return "Evidence SHA-256 does not match the source file";
  if (range === undefined) return "Invalid or missing evidence byte range";
  if (!sameRange(expected, range)) return `Evidence byte range should be ${expected.byteStart}–${expected.byteEnd}`;
  return undefined;
}

export async function scoreAnswer(fixtureDirectory: string, task: BenchmarkCase, answer: unknown): Promise<BenchmarkScore> {
  const claims = isRecord(answer) && Array.isArray(answer.claims) ? answer.claims as unknown[] : undefined;
  const score: BenchmarkScore = {
    expected: task.expected.length, reported: claims?.length ?? 0, correct: 0, verified: 0, unexpected: 0,
    passed: false, errors: [],
  };
  if (claims === undefined) score.errors.push("Answer must contain a claims array");

  const remaining = new Map<string, ExpectedClaim[]>();
  for (const expected of task.expected) {
    const key = factsKey(expected);
    const group = remaining.get(key) ?? [];
    group.push(expected);
    remaining.set(key, group);
  }

  const sources = new Map<string, Source>();
  const usedOccurrences = new Set<string>();
  const pending: (() => void)[] = [];
  for (const [index, claim] of (claims ?? []).entries()) {
    const number = index + 1;
    const facts = claimFacts(claim);
    if (facts === undefined) {
      score.unexpected += 1;
      score.errors.push(`Malformed claim ${number}`);
      continue;
    }
    const key = factsKey(facts);
    const group = remaining.get(key);
    if (group === undefined || group.length === 0) {
      score.unexpected += 1;
      score.errors.push(`${group === undefined ? "Unexpected" : "Duplicate"} claim ${number} ${key}`);
      continue;
    }

    let source = sources.get(facts.file);
    if (source === undefined) {
      source = await readSource(fixtureDirectory, facts.file);
      sources.set(facts.file, source);
    }
    const rawEvidence = (claim as Record<string, unknown>).evidence;
    const evidence = isRecord(rawEvidence) ? rawEvidence : undefined;
    const range = evidence === undefined ? undefined : coordinates(evidence, source);
    const occurrence = JSON.stringify([key, range?.byteStart, range?.byteEnd]);
    if (usedOccurrences.has(occurrence)) {
      score.unexpected += 1;
      score.errors.push(`Duplicate claim ${number} ${key}`);
      continue;
    }

    usedOccurrences.add(occurrence);
    const matchedSource = source;
    const check = (position: number) => {
      const [expected] = group.splice(position, 1);
      if (expected === undefined) {
        score.unexpected += 1;
        score.errors.push(`Duplicate claim ${number} ${key}`);
        return;
      }
      score.correct += 1;
      const issue = evidenceIssue(expected, evidence, range, matchedSource);
      if (issue === undefined) score.verified += 1;
      else score.errors.push(`${issue} for claim ${number} ${key}`);
    };
    const matchingRange = group.findIndex((expected) => sameRange(expected, range));
    if (matchingRange < 0) pending.push(() => check(0));
    else check(matchingRange);
  }

  // Reserve exact occurrences before assigning fact-only matches in the same file.
  for (const check of pending) check();

  for (const [key, group] of remaining) {
    for (const expected of group) score.errors.push(`Missing claim ${key} at ${expected.byteStart}–${expected.byteEnd}`);
  }
  score.passed = score.errors.length === 0;
  return score;
}

export function scoreProjection(fixtureDirectory: string, task: BenchmarkCase, analysis: Analysis) {
  const claims = [
    ...analysis.edges.filter(({ file, kind }) => file === "entry.js" && kind !== "import"),
    ...(analysis.unknowns ?? []).filter(({ file, reason }) => file === "entry.js" && reason === "dynamic-import-target")
      .map(({ file, evidence }) => ({ kind: "unknown", file, specifier: null, imported: null, exported: null, evidence })),
  ];
  return scoreAnswer(fixtureDirectory, task, { claims });
}
