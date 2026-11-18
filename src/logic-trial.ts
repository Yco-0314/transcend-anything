import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { readBounded } from "./local-archive.ts";
import { synthesizeShannon, type Expression } from "./logic-synthesis.ts";

type Packet = { inputs: string[]; outputs: { name: string; baseline: Expression; expected: string }[] };
const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;

function record(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
      || !keys.every((key) => Object.hasOwn(value, key))) throw new Error("Invalid logic " + label + ".");
  return value as Record<string, unknown>;
}

function parsePacket(bytes: Buffer): Packet {
  const { schemaVersion, inputs, outputs } = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    ["schemaVersion", "inputs", "outputs"], "packet");
  if (schemaVersion !== 1 || !Array.isArray(inputs) || !inputs.length || inputs.length > 12
      || !inputs.every((name) => typeof name === "string" && identifier.test(name)) || new Set(inputs).size !== inputs.length
      || !Array.isArray(outputs) || !outputs.length || outputs.length > 32) throw new Error("Invalid logic version, inputs or outputs.");
  const names = new Set<string>();
  const variables = new Set<string>(inputs);
  const assignments = 2 ** inputs.length;
  let nodes = 0;
  function expression(value: unknown, depth: number): Expression {
    if (++nodes > 2048 || depth > 32) throw new Error("Logic expression budget exceeded.");
    if (typeof value === "boolean") return value;
    if (typeof value === "string" && variables.has(value)) return value;
    if (!Array.isArray(value)) throw new Error("Invalid logic value or unknown input.");
    const [op, left, right] = value;
    if (op === "not" && value.length === 2) return [op, expression(left, depth + 1)];
    if ((op === "and" || op === "or" || op === "xor") && value.length === 3) {
      return [op, expression(left, depth + 1), expression(right, depth + 1)];
    }
    throw new Error("Invalid logic operator or arity.");
  }
  return { inputs, outputs: outputs.map((value) => {
    const { name, baseline, expected } = record(value, ["name", "baseline", "expected"], "output");
    if (typeof name !== "string" || !identifier.test(name) || names.has(name) || typeof expected !== "string"
        || expected.length !== assignments || /[^01]/u.test(expected)) throw new Error("Invalid logic output or truth table.");
    names.add(name);
    return { name, baseline: expression(baseline, 1), expected };
  }) };
}

function negate(value: Expression): Expression {
  if (typeof value === "boolean") return !value;
  if (Array.isArray(value) && value[0] === "not") return value[1];
  return ["not", value];
}

function simplify(value: Expression): Expression {
  if (!Array.isArray(value)) return value;
  const [op, left, right] = value;
  const a = simplify(left);
  if (op === "not") return negate(a);
  const b = simplify(right);
  if (isDeepStrictEqual(a, b)) return op === "xor" ? false : a;
  if (typeof a === "boolean" || typeof b === "boolean") {
    const fixed = typeof a === "boolean" ? a : b as boolean;
    const other = typeof a === "boolean" ? b : a;
    if (op === "and") return fixed ? other : false;
    if (op === "or") return fixed ? true : other;
    return fixed ? negate(other) : other;
  }
  return [op, a, b];
}

function compile(value: Expression, bits: Map<string, number>): (index: number) => boolean {
  if (typeof value === "boolean") return () => value;
  if (typeof value === "string") {
    const mask = bits.get(value);
    return (index) => (mask & index) !== 0;
  }
  const [op, left, right] = value;
  const a = compile(left, bits);
  if (op === "not") return (index) => !a(index);
  const b = compile(right, bits);
  if (op === "and") return (index) => a(index) && b(index);
  if (op === "or") return (index) => a(index) || b(index);
  return (index) => a(index) !== b(index);
}

function cost(value: Expression): { operators: number; depth: number } {
  if (!Array.isArray(value)) return { operators: 0, depth: 0 };
  const left = cost(value[1]);
  const right = value[0] === "not" ? { operators: 0, depth: 0 } : cost(value[2]);
  return { operators: 1 + left.operators + right.operators, depth: 1 + Math.max(left.depth, right.depth) };
}

function truthTable(value: Expression, bits: Map<string, number>): boolean[] {
  const evaluate = compile(value, bits);
  return Array.from({ length: 2 ** bits.size }, (_, index) => evaluate(index));
}

function selectCandidate(baseline: Expression, behavior: boolean[], bits: Map<string, number>) {
  const rewrite = simplify(baseline);
  const rewriteCost = cost(rewrite);
  const proposed = synthesizeShannon(behavior, bits, rewriteCost);
  if (proposed !== undefined) {
    const proposedCost = cost(proposed);
    if (proposedCost.operators < rewriteCost.operators && proposedCost.depth <= rewriteCost.depth) {
      const proposedBehavior = truthTable(proposed, bits);
      if (behavior.every((value, index) => value === proposedBehavior[index])) {
        return { expression: proposed, behavior: proposedBehavior, strategy: "shannon-decomposition" as const };
      }
    }
  }
  return { expression: rewrite, behavior: truthTable(rewrite, bits), strategy: "tree-rewrite" as const };
}

function qualify(value: Expression, behavior: boolean[], expected: string, bits: Map<string, number>) {
  let matchedAssignments = 0;
  let firstMismatch: { index: number; inputs: Record<string, boolean>; expected: boolean; actual: boolean } | null = null;
  for (let index = 0; index < expected.length; index++) {
    const wanted = expected[index] === "1";
    const actual = behavior[index];
    if (actual === wanted) matchedAssignments++;
    else firstMismatch ??= { index, inputs: Object.fromEntries([...bits].map(([name, mask]) => [name, (index & mask) !== 0])),
      expected: wanted, actual };
  }
  return { expression: value, ...cost(value), matchedAssignments, firstMismatch };
}

/** Generate equivalent candidates, then qualify each output against its independent truth table. */
export function qualifyLogic(bytes: Buffer) {
  const packet = parsePacket(bytes);
  const bits = new Map(packet.inputs.map((name, index) => [name, 2 ** index]));
  const outputs = packet.outputs.map(({ name, baseline, expected }) => {
    const behavior = truthTable(baseline, bits);
    const candidate = selectCandidate(baseline, behavior, bits);
    return { name, strategy: candidate.strategy, baseline: qualify(baseline, behavior, expected, bits),
      candidate: qualify(candidate.expression, candidate.behavior, expected, bits) };
  });
  const reasons = [];
  if (outputs.some(({ baseline, candidate }) => baseline.firstMismatch || candidate.firstMismatch)) reasons.push("truth-table-mismatch");
  if (outputs.some(({ baseline, candidate }) => baseline.operators < candidate.operators || baseline.depth < candidate.depth)) {
    reasons.push("cost-regression");
  }
  if (!outputs.some(({ baseline, candidate }) => baseline.operators > candidate.operators)) reasons.push("no-operator-reduction");
  const method = outputs.some(({ strategy }) => strategy === "shannon-decomposition")
    ? "boolean-tree-synthesis@1" : "boolean-tree-simplification@1";
  return { inputs: packet.inputs, report: { schemaVersion: 1, method, status: reasons.length ? "rejected" : "ready",
    inputSha256: createHash("sha256").update(bytes).digest("hex"), assignments: 2 ** packet.inputs.length, reasons, outputs } };
}

export async function runLogicTrial(path: string) {
  return qualifyLogic(await readBounded(path, 256 * 1024)).report;
}
