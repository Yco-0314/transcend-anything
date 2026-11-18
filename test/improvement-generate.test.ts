import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { executeImprovement } from "../src/improvement-domains.ts";
import { generateImprovementCandidates } from "../src/improvement-generate.ts";

const code = stripTypeScriptTypes(await readFile(new URL("../src/project-observations.ts", import.meta.url), "utf8"))
  .replace(/^import type[^\n]*\n/u, "")
  + "\nexport function run({ facts, policy }) { return projectObservations(facts, policy); }\n";
const seed = { entrypoint: "run", source: code };
const urgent = { when: { priority: "urgent" }, then: { queue: "urgent" } };
const workflow = { defaultQueue: "general", rules: [urgent] };
const corrected = (runId: string, input: unknown, observed: unknown, expected: unknown) => ({
  runId, input, expected, output: { status: "returned" as const, output: observed },
});

test("workflow generation derives a rule from correction fields and preserves higher priority routes", async () => {
  const expected = { followUp: "Please supply your order reference." };
  const input = { topic: "delivery", requestedQueue: "returns", unrelated: "sensitive example field" };
  const context = { domain: "workflow" as const, release: { id: "seed", artifact: workflow },
    development: [corrected("corrected", input, { queue: "general" }, expected), { runId: "no-label", input }] };
  const result = generateImprovementCandidates(context, 2);
  assert.equal(result.parent, "seed");
  assert.equal(result.budget, 2);
  assert.deepEqual(result.developmentRuns, ["corrected"]);
  assert.equal(result.candidates.length, 2);
  assert.ok(!JSON.stringify(result.candidates).includes("sensitive example field"));
  assert.deepEqual(workflow.rules, [urgent]);
  const candidate = result.candidates[0];
  assert.deepEqual(await executeImprovement("workflow", candidate, { topic: "delivery", requestedQueue: "sales" }), expected);
  assert.deepEqual(await executeImprovement("workflow", candidate, { ...input, priority: "urgent" }), urgent.then);
  const known = { topic: "delivery", orderId: "never copied to a rule" };
  const routed = { queue: "fulfillment" };
  const second = generateImprovementCandidates({ domain: "workflow", release: { id: "g1", artifact: candidate },
    development: [corrected("new-correction", known, { queue: "general" }, routed)] });
  assert.deepEqual(await executeImprovement("workflow", second.candidates[0], { ...known, orderId: "later" }), routed);
  assert.deepEqual(await executeImprovement("workflow", second.candidates[0], input), expected);
});

test("workflow generation tries a combined edit with two independent corrections", async () => {
  const cases = [
    corrected("delivery", { topic: "delivery" }, { queue: "general" }, { queue: "fulfillment" }),
    corrected("returns", { topic: "returns" }, { queue: "general" }, { queue: "refunds" }),
  ];
  const { candidates } = generateImprovementCandidates({ domain: "workflow", release: { id: "seed", artifact: workflow },
    development: cases }, 1);
  assert.equal(candidates.length, 1);
  for (const { input, expected } of cases) assert.deepEqual(await executeImprovement("workflow", candidates[0], input), expected);
});

function link(specifier: string | null, byteStart: number) {
  return { kind: "dynamic-import", file: "app.js", specifier, imported: null, exported: null,
    evidence: { sha256: "a".repeat(64), byteStart, byteEnd: byteStart + 15 } };
}

const projection = (links: ReturnType<typeof link>[]) => ({
  facts: { provider: "ta-javascript@1", sourceEvidenceId: "ev_" + "a".repeat(64), links }, policy: { namedReexports: true },
});

test("coding generation retains relative and package imports when adding Node-prefixed targets", async () => {
  const relative = link("./settings.js", 0);
  const bare = link("@sample/client", 20);
  const unknown = link(null, 40);
  const input = projection([relative, bare, unknown]);
  const before = await executeImprovement("coding", seed, input) as { edges: unknown[]; unknowns: unknown[] };
  const expectedRelative = { ...before, edges: [relative] };
  const first = generateImprovementCandidates({ domain: "coding", release: { id: "seed", artifact: seed },
    development: [corrected("relative-correction", input, before, expectedRelative)] });
  assert.ok(first.candidates.length > 0);
  assert.ok(!JSON.stringify(first.candidates).includes(relative.specifier!));
  assert.deepEqual(await executeImprovement("coding", first.candidates[0], input), expectedRelative);
  const expectedBoth = { ...before, edges: [relative, bare] };
  const second = generateImprovementCandidates({ domain: "coding", release: { id: "g1", artifact: first.candidates[0] },
    development: [corrected("package-correction", input, expectedRelative, expectedBoth)] });
  assert.equal(second.parent, "g1");
  assert.deepEqual(await executeImprovement("coding", second.candidates[0], input), expectedBoth);
  const later = projection([link("../other.js", 0), link("plain-package/subpath", 20), unknown]);
  assert.deepEqual(await executeImprovement("coding", second.candidates[0], later),
    { ...before, edges: later.facts.links.slice(0, 2) });
  const builtin = link("node:fs/promises", 60);
  const correctedInput = projection([relative, bare, unknown, builtin]);
  const previous = await executeImprovement("coding", second.candidates[0], correctedInput);
  const third = generateImprovementCandidates({ domain: "coding", release: { id: "g2", artifact: second.candidates[0] },
    development: [corrected("node-correction", correctedInput, previous, { ...before, edges: [relative, bare, builtin] })] });
  assert.equal(third.candidates.length, 1);
  assert.ok(!third.candidates[0].source.includes(builtin.specifier!));
  const heldOut = projection([link("node:_http_agent", 0), link("./other.js", 20), link("pkg/path", 40), unknown]);
  const stillUnknown = { ...before, edges: heldOut.facts.links.slice(0, 3) };
  assert.deepEqual(await executeImprovement("coding", third.candidates[0], heldOut), stillUnknown);
});

test("coding generation declines forged or unrelated output changes", async () => {
  const input = projection([link("./settings.js", 0)]);
  const before = await executeImprovement("coding", seed, input) as { edges: unknown[]; unknowns: unknown[] };
  for (const expected of [{ ...before, edges: [link("./fabricated.js", 0)] }, { ...before, unknowns: [{ file: "wrong" }] }]) {
    const result = generateImprovementCandidates({ domain: "coding", release: { id: "seed", artifact: seed },
      development: [corrected("unsupported-correction", input, before, expected)] });
    assert.deepEqual(result.candidates, []);
  }
  assert.throws(() => generateImprovementCandidates({ domain: "coding", release: { id: "seed", artifact: seed },
    development: [] }, 0), /budget/i);
});

test("coding generation recognizes the built projector used by the installed CLI", async () => {
  const installed = { ...seed, source: ts.transpileModule(code,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText };
  const relative = link("./settings.js", 0);
  const input = projection([relative]);
  const before = await executeImprovement("coding", installed, input) as { edges: unknown[]; unknowns: unknown[] };
  const expected = { ...before, edges: [relative] };
  const result = generateImprovementCandidates({ domain: "coding", release: { id: "seed", artifact: installed },
    development: [corrected("relative-correction", input, before, expected)] });
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(await executeImprovement("coding", result.candidates[0], input), expected);
});

const intakePolicy = { schemaVersion: 1, checks: [
  { id: "batch-id", field: "batchId", kind: "required" },
  { id: "intake-state", field: "state", kind: "enum", values: ["ready", "held"] },
  { id: "intake-region", field: "region", kind: "enum", values: ["north", "south", "west"] },
] };
const acceptedIntake = { valid: true, failures: [] };
const rejectedIntake = (...failures: string[]) => ({ valid: false, failures });

test("data quality generation leaves ambiguous or contradictory categories to review", async () => {
  const exact = { batchId: "synthetic-1", state: "staged", region: "north" };
  const conflict = { batchId: "synthetic-2", state: "staged", region: "other" };
  const both = { batchId: "synthetic-3", state: "staged", region: "other" };
  const freeText = { batchId: "synthetic-4", state: "descriptive free text", region: "north" };
  const example = async (runId: string, input: object, expected: unknown) => corrected(runId, input,
    await executeImprovement("data-quality", intakePolicy, input), expected);
  const exactCorrection = await example("exact", exact, acceptedIntake);
  const contradictoryCorrection = await example("conflict", conflict, rejectedIntake("intake-state"));
  const ambiguousCorrection = await example("multiple", both, acceptedIntake);
  const freeTextCorrection = await example("free-text", freeText, acceptedIntake);
  const generate = (development: typeof exactCorrection[]) => generateImprovementCandidates({ domain: "data-quality",
    release: { id: "seed", artifact: intakePolicy }, development });
  const scoped = generate([exactCorrection, contradictoryCorrection]).candidates;
  assert.equal(scoped.length, 1);
  assert.deepEqual(await executeImprovement("data-quality", scoped[0], exact), rejectedIntake("intake-state"));
  assert.deepEqual(await executeImprovement("data-quality", scoped[0], conflict), rejectedIntake("intake-state"));
  assert.deepEqual(generate([ambiguousCorrection, freeTextCorrection]).candidates, []);
  assert.equal(generate([exactCorrection]).candidates.length, 1);
  assert.deepEqual(intakePolicy.checks[1].values, ["ready", "held"]);
});

test("data quality generation combines exact enum additions and removals", async () => {
  const additions = { batchId: "add", state: "staged", region: "north" };
  const retire = { batchId: "retire", state: "held", region: "unknown" };
  const anchor = { batchId: "anchor", state: "ready", region: "north" };
  const development = [
    corrected("add-staged", additions, rejectedIntake("intake-state"), acceptedIntake),
    corrected("retire-held", retire, rejectedIntake("intake-region"), rejectedIntake("intake-state", "intake-region")),
  ];
  const { candidates } = generateImprovementCandidates({ domain: "data-quality",
    release: { id: "seed", artifact: intakePolicy }, development }, 1);
  assert.equal(candidates.length, 1);
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], additions), acceptedIntake);
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], { ...retire, region: "south" }),
    rejectedIntake("intake-state"));
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], retire),
    rejectedIntake("intake-state", "intake-region"));
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], anchor), acceptedIntake);
  assert.deepEqual(intakePolicy.checks[1].values, ["ready", "held"]);
});

test("data quality generation leaves contradicted removals and the last enum value for review", async () => {
  const held = { batchId: "retire", state: "held", region: "north" };
  const correction = corrected("retire-held", held, acceptedIntake, rejectedIntake("intake-state"));
  const contradictory = corrected("keep-held", { state: "held", region: "south" }, rejectedIntake("batch-id"), acceptedIntake);
  const ambiguous = corrected("ambiguous-retirement", held, acceptedIntake, rejectedIntake("intake-state", "intake-region"));
  const generate = (artifact: unknown, development: typeof correction[]) =>
    generateImprovementCandidates({ domain: "data-quality", release: { id: "seed", artifact }, development }).candidates;
  assert.equal(generate(intakePolicy, [correction]).length, 1);
  assert.deepEqual(generate(intakePolicy, [correction, contradictory]), []);
  assert.deepEqual(generate(intakePolicy, [ambiguous]), []);
  const wrongOrder = corrected("wrong-failure-order", { ...held, region: "unknown" }, rejectedIntake("intake-region"),
    rejectedIntake("intake-region", "intake-state"));
  assert.deepEqual(generate(intakePolicy, [wrongOrder]), []);
  const lastValue = { schemaVersion: 1, checks: [{ id: "intake-state", field: "state", kind: "enum", values: ["held"] }] };
  assert.deepEqual(generate(lastValue, [correction]), []);
});

test("data quality generation can remove a reviewed non-string enum literal", async () => {
  const artifact = { schemaVersion: 1, checks: [{ id: "intake-state", field: "state", kind: "enum", values: [null, true, 0] }] };
  const legacy = { state: null };
  const { candidates } = generateImprovementCandidates({ domain: "data-quality", release: { id: "seed", artifact },
    development: [corrected("retire-null", legacy, acceptedIntake, rejectedIntake("intake-state"))] });
  assert.equal(candidates.length, 1);
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], legacy), rejectedIntake("intake-state"));
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], { state: true }), acceptedIntake);
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], { state: 0 }), acceptedIntake);
});

test("the CLI makes two generated data quality improvements and preserves the first repair", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-quality-generation-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", workspace]);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const call = (expected: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "--workspace", workspace, ...args], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, expected, result.stderr || result.error?.message || result.stdout);
    return expected === 0 ? JSON.parse(result.stdout) : result.stderr;
  };
  const snapshot = async (name: string, value: unknown) => {
    const path = join(workspace, `${name}.json`);
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const object = "synthetic-inventory";
  const spec = await snapshot("spec", { domain: "data-quality", artifact: intakePolicy,
    gate: { minPairs: 1, minAgeMs: 0 }, cases: [
      { id: "protected-ready", input: { batchId: "anchor-valid", state: "ready", region: "north" },
        expected: acceptedIntake, protected: true },
      { id: "protected-unknown", input: { batchId: "anchor-invalid", state: "unknown", region: "south" },
        expected: rejectedIntake("intake-state"), protected: true },
      { id: "holdout-staged", input: { batchId: "registered-case", state: "staged", region: "south" },
        expected: acceptedIntake },
      { id: "holdout-central", input: { batchId: "registered-region", state: "ready", region: "central" },
        expected: acceptedIntake },
    ] });
  const correction = await snapshot("correction", { source: "synthetic-data-quality-review", expected: acceptedIntake,
    baseline: { accepted: false, protectedPass: true } });
  const feedback = await snapshot("paired-feedback", { source: "synthetic-data-quality-paired-review",
    baseline: { accepted: false, protectedPass: true }, candidate: { accepted: true, protectedPass: true } });
  const rounds = [
    { category: "staged", check: "intake-state", holdout: "holdout-staged",
      development: { batchId: "staged-development", state: "staged", region: "north" },
      qualification: { batchId: "staged-qualification", state: "staged", region: "west" } },
    { category: "central", check: "intake-region", holdout: "holdout-central",
      development: { batchId: "central-development", state: "staged", region: "central" },
      qualification: { batchId: "central-qualification", state: "held", region: "central" } },
  ];
  let { release: active } = call(0, "improvement-init", object, spec);
  let expectedChecks = intakePolicy.checks;
  const gains: string[] = [];
  const qualified: { path: string; runId: string }[] = [];
  for (const round of rounds) {
    const sample = await snapshot(`${round.category}-development`, round.development);
    const development = call(0, "improvement-run", object, sample);
    assert.equal(development.releaseId, active.id);
    assert.deepEqual(development.baseline.output, rejectedIntake(round.check));
    call(0, "improvement-feedback", object, development.id, correction);

    const trial = call(0, "improvement-propose", object, "--budget", "1");
    assert.equal(trial.status, "ready");
    assert.equal(trial.parent, active.id);
    assert.equal(trial.generation.method, "corrected-data-quality-enum-v2");
    assert.deepEqual(trial.developmentRuns, [development.id]);
    expectedChecks = expectedChecks.map((check) => check.id === round.check && check.values
      ? { ...check, values: [...check.values, round.category] } : check);
    assert.deepEqual(trial.artifact.checks, expectedChecks);
    assert.deepEqual(trial.decision.gained, [round.holdout]);
    assert.deepEqual(trial.decision.lost, []);
    assert.deepEqual(trial.decision.failedProtected, []);
    gains.push(round.holdout);
    const passes = trial.decision.candidate.filter(({ passed }) => passed).map(({ id }) => id);
    assert.deepEqual(passes, ["protected-ready", "protected-unknown", ...gains]);
    assert.match(call(2, "improvement-promote", object, trial.id), /mature matched feedback/i);

    const path = await snapshot(`${round.category}-qualification`, round.qualification);
    const paired = call(0, "improvement-run", object, path, trial.id);
    assert.deepEqual(paired.baseline.output, rejectedIntake(round.check));
    assert.deepEqual(paired.candidate.output, acceptedIntake);
    call(0, "improvement-feedback", object, paired.id, feedback);
    const { release } = call(0, "improvement-promote", object, trial.id);
    assert.equal(release.parent, active.id);
    active = release;
    qualified.push({ path, runId: paired.id });
  }
  for (const { path, runId } of qualified) {
    assert.deepEqual(call(0, "improvement-run", object, path).baseline.output, acceptedIntake);
    assert.equal(call(0, "improvement-replay", object, runId).reproduced, true);
  }
});
