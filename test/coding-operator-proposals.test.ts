import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeImprovement } from "../src/improvement-domains.ts";
import { generateImprovementCandidates } from "../src/improvement-generate.ts";

const seed = { entrypoint: "quote", source: [
  'const description = "literal /* ta:edit */ < text";',
  '// This is documentation /* ta:edit */ <= not an edit site.',
  'export function quote(input) {',
  '  const eligible = input.mass /* ta:edit */ < 100;',
  '  const cost = input.base /* ta:edit */ - input.service;',
  '  return { eligible, cost, description };',
  '}',
].join("\n") };
const output = (eligible: boolean, cost: number) => ({ eligible, cost, description: "literal /* ta:edit */ < text" });

test("operator candidates use only actual marked tokens and only when there is a corrected failure", async () => {
  const release = { id: "seed", artifact: seed };
  const input = { mass: 100, base: 21, service: 0 };
  const before = output(false, 21);
  const development = [{ runId: "boundary", input, output: { status: "returned", output: before }, expected: before }];
  const context = { domain: "coding" as const, release, development };
  assert.equal(generateImprovementCandidates(context, 2).candidates.length, 0);
  development[0].expected = output(true, 21);
  const result = generateImprovementCandidates(context, 2);
  assert.equal(result.method, "corrected-annotated-operators-v1");
  assert.equal(result.candidates.length, 2);
  const [boundary, arithmetic] = result.candidates as typeof seed[];
  assert.equal(boundary.source, seed.source.replace("input.mass /* ta:edit */ <", "input.mass /* ta:edit */ <="));
  assert.equal(arithmetic.source, seed.source.replace("input.base /* ta:edit */ -", "input.base /* ta:edit */ +"));
  assert.deepEqual(await executeImprovement("coding", boundary, input), development[0].expected);
});

test("a new division token stays separate from an adjacent block comment", async () => {
  const artifact = { entrypoint: "divide", source:
    "export function divide({ left, right }) {\n  return left /* ta:edit */ */* retained */ right;\n}\n" };
  const input = { left: 12, right: 3 };
  const { candidates } = generateImprovementCandidates({ domain: "coding", release: { id: "seed", artifact },
    development: [{ runId: "division", input, output: { status: "returned", output: 36 }, expected: 4 }] }, 1);
  assert.equal(await executeImprovement("coding", candidates[0], input), 4);
  assert.match((candidates[0] as typeof artifact).source, /\/ \/\* retained \*\//u);
});

test("an oversized edit leaves the budget available for a size-preserving edit", async () => {
  const program = "export const compare = (value) => value /* ta:edit */ < 100;\n//";
  const source = program + "x".repeat(256 * 1024 - Buffer.byteLength(program));
  const artifact = { entrypoint: "compare", source };
  const { candidates } = generateImprovementCandidates({ domain: "coding", release: { id: "seed", artifact },
    development: [{ runId: "compare", input: 101, output: { status: "returned", output: false }, expected: true }] }, 1);
  assert.equal(candidates.length, 1);
  assert.equal(Buffer.byteLength((candidates[0] as typeof artifact).source), Buffer.byteLength(source));
  assert.equal(await executeImprovement("coding", candidates[0], 101), true);
});

test("two generated operator trials promote with separate feedback and retain earlier behavior", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-operator-lineage-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", workspace]);
  const cli = process.env.TA_TEST_CLI ?? fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const call = (expected: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "--workspace", workspace, ...args], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, expected, result.stderr || result.error?.message || result.stdout);
    return expected === 0 ? JSON.parse(result.stdout) : result.stderr;
  };
  const save = async (name: string, value: unknown) => {
    const path = join(workspace, name + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const object = "shipping-quote";
  const spec = await save("spec", { domain: "coding", artifact: seed, gate: { minPairs: 1, minAgeMs: 0 }, cases: [
    { id: "protected-rejection", input: { mass: 101, base: 12, service: 0 }, expected: output(false, 12), protected: true },
    { id: "protected-acceptance", input: { mass: 50, base: 12, service: 0 }, expected: output(true, 12), protected: true },
    { id: "frozen-limit", input: { mass: 100, base: 60, service: 0 }, expected: output(true, 60) },
    { id: "frozen-charge", input: { mass: 49, base: 60, service: 7 }, expected: output(true, 67) },
  ] });
  const rounds = [
    { gained: "frozen-limit", development: { mass: 100, base: 73, service: 0 }, expected: output(true, 73),
      qualification: { mass: 100, base: 90, service: 0 }, qualified: output(true, 90) },
    { gained: "frozen-charge", development: { mass: 19, base: 83, service: 4 }, expected: output(true, 87),
      qualification: { mass: 42, base: 39, service: 6 }, qualified: output(true, 45) },
  ];
  const feedback = await save("paired", { source: "quote-spec-paired-oracle",
    baseline: { accepted: false, protectedPass: true }, candidate: { accepted: true, protectedPass: true } });
  let { release } = call(0, "improvement-init", object, spec);
  const saved: { path: string; run: string; expected: unknown }[] = [];
  for (const round of rounds) {
    const input = await save(round.gained + "-development", round.development);
    const single = call(0, "improvement-run", object, input);
    const correction = await save(round.gained + "-correction", { source: "quote-spec-oracle", expected: round.expected,
      baseline: { accepted: false, protectedPass: true } });
    call(0, "improvement-feedback", object, single.id, correction);
    const trial = call(0, "improvement-propose", object, "--budget", "2");
    assert.equal(trial.parent, release.id);
    assert.equal(trial.generation.method, "corrected-annotated-operators-v1");
    assert.deepEqual(trial.decision.gained, [round.gained]);
    assert.deepEqual(trial.decision.lost, []);
    assert.deepEqual(trial.decision.failedProtected, []);
    assert.match(call(2, "improvement-promote", object, trial.id), /mature matched feedback/i);
    const path = await save(round.gained + "-qualification", round.qualification);
    const paired = call(0, "improvement-run", object, path, trial.id);
    assert.deepEqual(paired.candidate.output, round.qualified);
    assert.notDeepEqual(paired.baseline.output, round.qualified);
    call(0, "improvement-feedback", object, paired.id, feedback);
    const promoted = call(0, "improvement-promote", object, trial.id);
    assert.equal(promoted.release.parent, release.id);
    release = promoted.release;
    saved.push({ path, run: paired.id, expected: round.qualified });
  }
  for (const item of saved) {
    assert.deepEqual(call(0, "improvement-run", object, item.path).baseline.output, item.expected);
    assert.equal(call(0, "improvement-replay", object, item.run).reproduced, true);
  }
});
