import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { lowerU16, parseU16, u16CompilerVersion, u16SourceLimit, type Expression } from "./u16-language.ts";

const inputs = 65536;
const referenceBytes = inputs * 2;
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
type Binary = Extract<Expression, { kind: "binary" }>["operator"];
const operations: Record<Binary, (a: number, b: number) => number> = {
  "+": (a, b) => (a + b) & 65535, "-": (a, b) => (a - b) & 65535, "*": (a, b) => (a * b) & 65535,
  "&": (a, b) => a & b, "|": (a, b) => a | b, "^": (a, b) => a ^ b,
  "<<": (a, b) => b < 16 ? (a << b) & 65535 : 0, ">>": (a, b) => b < 16 ? a >>> b : 0,
  "==": (a, b) => Number(a === b), "!=": (a, b) => Number(a !== b),
  "<": (a, b) => Number(a < b), "<=": (a, b) => Number(a <= b),
  ">": (a, b) => Number(a > b), ">=": (a, b) => Number(a >= b),
};

function evaluator(node: Expression): (x: number) => number {
  switch (node.kind) {
    case "input": return (x) => x;
    case "literal": return () => node.value;
    case "unary": {
      const arg = evaluator(node.operand);
      return node.operator === "-" ? (x) => -arg(x) & 65535 : (x) => arg(x) ^ 65535;
    }
    case "conditional": {
      const test = evaluator(node.test), yes = evaluator(node.yes), no = evaluator(node.no);
      return (x) => test(x) !== 0 ? yes(x) : no(x);
    }
    case "binary": {
      const left = evaluator(node.left), right = evaluator(node.right), apply = operations[node.operator];
      return (x) => apply(left(x), right(x));
    }
  }
}

function measure(source: Buffer, reference: Buffer) {
  const body = parseU16(source);
  const evaluate = evaluator(body);
  const c11 = lowerU16(body, "c11"), kernel = lowerU16(body, "linux-kernel");
  const outputs = Buffer.allocUnsafe(referenceBytes);
  let mismatches = 0;
  let firstMismatch: { input: number; expected: number; actual: number } | null = null;
  for (let input = 0; input < inputs; input++) {
    const actual = evaluate(input);
    outputs.writeUInt16LE(actual, input * 2);
    const expected = reference.readUInt16LE(input * 2);
    if (actual !== expected) {
      mismatches++;
      firstMismatch ??= { input, expected, actual };
    }
  }
  return { c11, kernel, outputs, report: {
    sourceSha256: digest(source), outputSha256: digest(outputs), c11Sha256: digest(c11), kernelCSha256: digest(kernel),
    mismatches, firstMismatch,
  } };
}

function qualify(baselineSource: Buffer, candidateSource: Buffer, reference: Buffer) {
  if (reference.length !== referenceBytes) throw new Error("Expected 131072 reference bytes, one little-endian u16 per input.");
  const baseline = measure(baselineSource, reference), candidate = measure(candidateSource, reference);
  let fixed = 0, regressed = 0;
  for (let offset = 0; offset < referenceBytes; offset += 2) {
    const expected = reference.readUInt16LE(offset);
    const before = baseline.outputs.readUInt16LE(offset) === expected;
    const after = candidate.outputs.readUInt16LE(offset) === expected;
    if (after && !before) fixed++;
    if (before && !after) regressed++;
  }
  const status = candidate.report.mismatches ? "rejected" : baseline.report.mismatches ? "repaired" : "equivalent";
  const report = { schemaVersion: 1, language: u16CompilerVersion, method: "u16-reference-trial@1", status, inputs,
    referenceSha256: digest(reference), baseline: baseline.report, candidate: candidate.report, fixed, regressed };
  const derived = { "report.json": JSON.stringify(report, null, 2) + "\n",
    "baseline.c": baseline.c11, "candidate.c": candidate.c11,
    "baseline.kernel.c": baseline.kernel, "candidate.kernel.c": candidate.kernel };
  return { report, derived };
}

async function readInputs(baseline: string, candidate: string, reference: string) {
  return Promise.all([readBounded(baseline, u16SourceLimit), readBounded(candidate, u16SourceLimit), readBounded(reference, referenceBytes)]);
}

export async function runU16Trial(workspace: string, baseline: string, candidate: string, reference: string) {
  const [before, after, truth] = await readInputs(baseline, candidate, reference);
  const { report, derived } = qualify(before, after, truth);
  const runDirectory = await writeLocalArchive(workspace, "u16-trial", {
    "baseline.u16": before, "candidate.u16": after, "reference.u16le": truth, ...derived,
  });
  return { runDirectory, report };
}

export async function replayU16Trial(directory: string) {
  const runDirectory = await realpath(directory);
  const [before, after, truth] = await readInputs(join(runDirectory, "baseline.u16"),
    join(runDirectory, "candidate.u16"), join(runDirectory, "reference.u16le"));
  const { report, derived } = qualify(before, after, truth);
  await Promise.all(Object.entries(derived).map(async ([file, value]) => {
    const bytes = Buffer.from(value);
    if (!(await readBounded(join(runDirectory, file), bytes.length + 1)).equals(bytes)) {
      throw new Error("u16 trial replay differs in " + file + ".");
    }
  }));
  return { runDirectory, report };
}
