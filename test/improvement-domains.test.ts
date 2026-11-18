import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import {
  evaluateImprovement, executeImprovement, validateImprovementArtifact, validateImprovementCases,
} from "../src/improvement-domains.ts";

const coding = (source: string, entrypoint = "run") => ({ source, entrypoint });
const protectedUrgent = { when: { priority: "urgent" }, then: { queue: "urgent-review" } };
const baselineWorkflow = { defaultQueue: "general", rules: [protectedUrgent] };
const firstWorkflow = { ...baselineWorkflow, rules: [protectedUrgent,
  { when: { requestedQueue: "billing" }, then: { queue: "billing" } },
  { when: { topic: "refund", hasOrderId: false }, then: { followUp: "What is your order number?" } },
] };
const secondWorkflow = { ...firstWorkflow, rules: [...firstWorkflow.rules,
  { when: { topic: "refund", hasOrderId: true }, then: { queue: "refunds" } },
] };

test("workflow rules preserve urgent routing and apply successive owner changes", async () => {
  const cases = [
    { id: "urgent", input: { priority: "urgent", requestedQueue: "billing", topic: "refund" },
      expected: { queue: "urgent-review" }, protected: true },
    { id: "explicit", input: { requestedQueue: "billing", topic: "refund" }, expected: { queue: "billing" } },
    { id: "question", input: { topic: "refund" }, expected: { followUp: "What is your order number?" } },
    { id: "known-order", input: { topic: "refund", orderId: "ORD-218" }, expected: { queue: "refunds" } },
    { id: "fallback", input: { requestedQueue: "unknown", subject: "Hello" },
      expected: { queue: "general" }, protected: true },
  ];
  const expected = (passed: boolean[]) => ({
    checks: cases.map(({ id, protected: guarded = false }, index) => ({ id, passed: passed[index], protected: guarded })),
  });
  assert.deepEqual(await evaluateImprovement("workflow", baselineWorkflow, cases), expected([true, false, false, false, true]));
  assert.deepEqual(await evaluateImprovement("workflow", firstWorkflow, cases), expected([true, true, true, false, true]));
  assert.deepEqual(await evaluateImprovement("workflow", secondWorkflow, cases), expected([true, true, true, true, true]));
  assert.deepEqual(await executeImprovement("workflow", secondWorkflow, { topic: "refund", orderId: "ORD-218" }),
    { queue: "refunds" });
});

test("coding snapshots run the TA projector contract and inherit earlier improvements", async () => {
  const original = await readFile(new URL("../src/project-observations.ts", import.meta.url), "utf8");
  const projector = stripTypeScriptTypes(original).replace('import type { Analysis, Edge, EvidenceFacts, Policy } from "./types.ts";', "");
  const baseline = `${projector}\nexport function run({ facts, policy }) { return projectObservations(facts, policy); }`;
  const first = baseline.replace('unknowns.push({ file, reason: "dynamic-import-target", evidence });\n      }',
    'unknowns.push({ file, reason: "dynamic-import-target", evidence });\n      } else {\n'
    + '        edges.push({ kind, file, specifier, imported: null, exported: null, evidence });\n      }');
  const second = first.replace("if (specifier === null || imported === null) continue;",
    'if (specifier === null) {\n      unknowns.push({ file, reason: "static-import-target", evidence });\n      continue;\n    }\n'
    + "    if (imported === null) continue;");
  const evidence = { sha256: "test-source", byteStart: 0, byteEnd: 18 };
  const identity = { provider: "ta", sourceEvidenceId: "test-source" };
  const file = "entry.js";
  const ordinary = { kind: "import", file, specifier: "./config.js", imported: "read", exported: null, evidence };
  const dynamic = { kind: "dynamic-import", file, specifier: "./scene.js", imported: null, exported: null, evidence };
  const incomplete = { ...ordinary, specifier: null };
  const observe = (link: typeof ordinary | typeof dynamic | typeof incomplete) => ({
    facts: { ...identity, links: [link] }, policy: { namedReexports: true },
  });
  const cases = [
    { id: "ordinary-import", input: observe(ordinary), expected: { ...identity, edges: [ordinary], unknowns: [] }, protected: true },
    { id: "runtime-target", input: observe({ ...dynamic, specifier: null }),
      expected: { ...identity, edges: [], unknowns: [{ file, reason: "dynamic-import-target", evidence }] }, protected: true },
    { id: "literal-target", input: observe(dynamic), expected: { ...identity, edges: [dynamic], unknowns: [] } },
    { id: "incomplete-static", input: observe(incomplete),
      expected: { ...identity, edges: [], unknowns: [{ file, reason: "static-import-target", evidence }] } },
  ];
  const expected = (passed: boolean[]) => ({
    checks: cases.map(({ id, protected: guarded = false }, index) => ({ id, passed: passed[index], protected: guarded })),
  });
  assert.deepEqual(await evaluateImprovement("coding", coding(baseline), cases), expected([true, true, false, false]));
  assert.deepEqual(await evaluateImprovement("coding", coding(first), cases), expected([true, true, true, false]));
  assert.deepEqual(await evaluateImprovement("coding", coding(second), cases), expected([true, true, true, true]));
});

test("the evaluator compares exact JSON structure, disregarding object key order", async () => {
  const artifact = coding("export const run = async (input) => input;");
  const { checks } = await evaluateImprovement("coding", artifact, [
    { id: "keys", input: { z: [1, null], a: true }, expected: { a: true, z: [1, null] } },
    { id: "array", input: [1, 2], expected: [2, 1] },
    { id: "extra", input: { extra: null }, expected: {} },
  ]);
  assert.deepEqual(checks.map(({ passed }) => passed), [true, false, false]);
});

test("artifact and case validation reject malformed or non-JSON data", async () => {
  assert.throws(() => validateImprovementArtifact("coding", coding("", "run")), /coding.*artifact/i);
  assert.throws(() => validateImprovementArtifact("coding", coding("x", " ")), /entrypoint/i);
  assert.throws(() => validateImprovementArtifact("coding", coding("x".repeat(257 * 1024))), /source/i);
  assert.throws(() => validateImprovementArtifact("workflow", { defaultQueue: "general", rules: [
    { when: { hasOrderId: "yes" }, then: { queue: "refunds" } },
  ] }), /rule/i);
  assert.throws(() => validateImprovementArtifact("workflow", { defaultQueue: "general", rules: [
    { when: { topic: "refund" }, then: { queue: "refunds", followUp: "Question?" } },
  ] }), /rule/i);
  assert.throws(() => validateImprovementCases([]), /cases/i);
  const fixture = { id: "duplicate", input: null, expected: null };
  assert.throws(() => validateImprovementCases([fixture, fixture]), /duplicate/i);
  assert.throws(() => validateImprovementCases([{ ...fixture, protected: "yes" }]), /protected/i);
  assert.throws(() => validateImprovementCases([{ ...fixture, input: { missing: undefined } }]), /input.*JSON/i);
  assert.throws(() => validateImprovementCases([{ ...fixture, expected: Infinity }]), /expected.*JSON/i);
  assert.throws(() => validateImprovementCases([{ ...fixture, expected: new Array(1) }]), /expected.*JSON/i);
  const cyclic = { self: null as unknown };
  cyclic.self = cyclic;
  assert.throws(() => validateImprovementCases([{ ...fixture, input: cyclic }]), /input.*JSON/i);
  await assert.rejects(executeImprovement("workflow", baselineWorkflow, { orderId: false }), /orderId/i);
});

test("plain JSON objects with special keys keep their own data", async () => {
  const value = JSON.parse('{"__proto__":{"x":1},"constructor":[false]}');
  const expected = { checks: [{ id: "own-keys", passed: true, protected: false }] };
  assert.deepEqual(await evaluateImprovement("coding", coding("export const run = (input) => input;"),
    [{ id: "own-keys", input: value, expected: value }]), expected);
});

test("code validation never executes an artifact and invalid execution rejects the trial", async () => {
  const throwsOnImport = coding('throw new Error("module body ran"); export function run() {}');
  assert.doesNotThrow(() => validateImprovementArtifact("coding", throwsOnImport));
  await assert.rejects(evaluateImprovement("coding", throwsOnImport, [
    { id: "error", input: null, expected: null },
  ]), /module body ran/i);
  await assert.rejects(executeImprovement("coding", coding("export const miss = () => 1;"), null), /entrypoint/i);
  await assert.rejects(executeImprovement("coding", coding("export const run = () => ({missing: undefined});"), null), /output.*JSON/i);
});

test("trusted modules run with an empty environment, bounded permissions and cancellation", async () => {
  assert.deepEqual(await executeImprovement("coding", coding("export const run = () => Object.keys(process.env);"), null), []);
  const fileRead = 'import { readFileSync } from "node:fs"; export const run = (path) => readFileSync(path, "utf8");';
  await assert.rejects(executeImprovement("coding", coding(fileRead), new URL(import.meta.url).pathname), /permission/i);
  const endless = coding("export function run() { while (true) {} }");
  const controller = new AbortController();
  const invocation = executeImprovement("coding", endless, null, { signal: controller.signal });
  controller.abort(new Error("owner cancelled"));
  await assert.rejects(invocation, /owner cancelled/i);
  await assert.rejects(executeImprovement("coding", endless, null), { name: "TimeoutError", message: /timed out/i });
});

test("third-party data quality policies use a versioned declarative contract through evaluate and execute", async () => {
  const { isImprovementDomain, improvementDomainContract } = await import("../src/improvement-domains.ts");
  assert.equal(isImprovementDomain("data-quality"), true);
  assert.equal(isImprovementDomain("constructor"), false);
  assert.deepEqual(improvementDomainContract("data-quality"), { schemaVersion: 1, permissions: [] });
  const policy = { schemaVersion: 1, checks: [
    { id: "customer", field: "customerId", kind: "required" },
    { id: "tags", field: "tags", kind: "type", type: "array" },
    { id: "amount", field: "amount", kind: "range", min: 0, max: 1000 },
    { id: "status", field: "status", kind: "enum", values: ["draft", "paid"] },
    { id: "own-only", field: "constructor", kind: "required" },
  ] };
  const incomplete = { customerId: null, tags: {}, amount: -1, status: "unknown" };
  const incompleteOutput = { valid: false, failures: ["customer", "tags", "amount", "status", "own-only"] };
  const complete = { customerId: "c-1", tags: [], amount: 1000, status: "paid", constructor: false };
  assert.deepEqual(await executeImprovement("data-quality", policy, incomplete), incompleteOutput);
  assert.deepEqual(await evaluateImprovement("data-quality", policy, [
    { id: "orders-valid", input: complete, expected: { valid: true, failures: [] } },
    { id: "orders-incomplete", input: incomplete, expected: incompleteOutput, protected: true },
  ]), { checks: [{ id: "orders-valid", passed: true, protected: false },
    { id: "orders-incomplete", passed: true, protected: true }] });
});

test("data quality rejects unknown versions, permissions and operations", async () => {
  const check = { id: "one", field: "name", kind: "required" };
  const policy = { schemaVersion: 1, checks: [check] };
  for (const invalid of [{ ...policy, schemaVersion: 2 }, { ...policy, permissions: ["network"] },
    { ...policy, checks: [{ ...check, kind: "code", source: "throw 0" }] },
    { ...policy, checks: [check, check] }, { ...policy, checks: [{ ...check, kind: "range", min: 3, max: 2 }] }]) {
    assert.throws(() => validateImprovementArtifact("data-quality", invalid), /data.quality/i);
  }
  await assert.rejects(executeImprovement("data-quality", policy, []), /data.quality.*record/i);
});

test("declarative evaluation cache keys include evaluator, source, policy and suite contents", async () => {
  const { evaluateCachedImprovement } = await import("../src/improvement-domains.ts");
  const policy = { schemaVersion: 1, checks: [{ id: "amount", field: "amount", kind: "range", min: 0 }] };
  const cases = [{ id: "cache-example", input: { amount: 1 }, expected: { valid: true, failures: [] } }];
  const identity = { evaluator: "evaluation-v1", sourceSha256: "a".repeat(64), key: "reviews" };
  const evaluate = (options = identity) => evaluateCachedImprovement("data-quality", policy, cases, options);
  const first = await evaluate();
  assert.equal(first.cache, "miss");
  first.checks[0].passed = false;
  assert.deepEqual(await evaluate(), { checks: [{ id: "cache-example", passed: true, protected: false }], cache: "hit" });
  assert.equal((await evaluate({ ...identity, evaluator: "evaluation-v2" })).cache, "miss");
  assert.equal((await evaluate({ ...identity, sourceSha256: "b".repeat(64) })).cache, "miss");
  assert.equal((await evaluate({ ...identity, key: "billing" })).cache, "miss");
  policy.checks[0].min = 2;
  assert.deepEqual(await evaluate(), { checks: [{ id: "cache-example", passed: false, protected: false }], cache: "miss" });
  cases[0].input.amount = 2;
  assert.deepEqual(await evaluate(), { checks: [{ id: "cache-example", passed: true, protected: false }], cache: "miss" });
  const aborted = AbortSignal.abort(new Error("discard evaluation"));
  await assert.rejects(evaluateCachedImprovement("data-quality", policy, cases, identity, { signal: aborted }), /discard evaluation/);
});

test("owner-supplied modules execute fresh through the suite cache API", async () => {
  const { evaluateCachedImprovement } = await import("../src/improvement-domains.ts");
  const artifact = coding("export const run = (input) => input;");
  const cases = [{ id: "execute", input: 42, expected: 42 }];
  const identity = { evaluator: "evaluation-v1" };
  for (let count = 0; count < 2; count++) {
    assert.deepEqual(await evaluateCachedImprovement("coding", artifact, cases, identity),
      { checks: [{ id: "execute", passed: true, protected: false }], cache: "bypass" });
  }
});
