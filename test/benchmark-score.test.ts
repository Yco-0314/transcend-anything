import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { scoreAnswer, type BenchmarkCase } from "../src/benchmark-score.ts";

const literalPrefix = 'const label = "茶 🍵"; export const load = () => ';
const literal = 'import("./theme.js")';
const unknownPrefix = "export const loadOther = (name) => ";
const unknown = "import(name)";
const firstLine = `${literalPrefix}${literal};\r\n`;
const content = `${firstLine}${unknownPrefix}${unknown};\r\n`;
const sha256 = createHash("sha256").update(content).digest("hex");
const task: BenchmarkCase = {
  id: "dynamic-imports",
  directory: "dynamic-imports",
  expected: [
    {
      kind: "dynamic-import", file: "entry.js", specifier: "./theme.js", imported: null, exported: null,
      byteStart: Buffer.byteLength(literalPrefix),
      byteEnd: Buffer.byteLength(literalPrefix + literal),
    },
    {
      kind: "unknown", file: "entry.js", specifier: null, imported: null, exported: null,
      byteStart: Buffer.byteLength(firstLine + unknownPrefix),
      byteEnd: Buffer.byteLength(firstLine + unknownPrefix + unknown),
    },
  ],
};

function byteClaim(expected: BenchmarkCase["expected"][number], digest = sha256) {
  const { byteStart, byteEnd, ...facts } = expected;
  return { ...facts, evidence: { sha256: digest, byteStart, byteEnd } };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ta-benchmark-score-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "entry.js"), content);
  return directory;
}

test("verifies equivalent UTF-8 byte ranges and REA UTF-16 coordinates", async (t) => {
  const directory = await fixture(t);
  const startColumn = literalPrefix.length;
  const claims = [
    {
      ...byteClaim(task.expected[0]),
      evidence: { sha256, startLine: 1, startColumn, endLine: 1, endColumn: startColumn + literal.length },
    },
    byteClaim(task.expected[1]),
  ];
  assert.deepEqual(await scoreAnswer(directory, task, { claims }), {
    expected: 2, reported: 2, correct: 2, verified: 2, unexpected: 0, passed: true, errors: [],
  });
});

test("scores matching facts while distinguishing missing, forged and shifted evidence", async (t) => {
  const directory = await fixture(t);
  const first = byteClaim(task.expected[0]);
  const second = byteClaim(task.expected[1]);
  const missing = await scoreAnswer(directory, task, { claims: [{ ...first, evidence: undefined }, second] });
  assert.equal(missing.correct, 2);
  assert.equal(missing.verified, 1);
  assert.equal(missing.passed, false);
  assert.match(missing.errors[0], /missing evidence/i);

  const wrong = await scoreAnswer(directory, task, { claims: [
    { ...first, evidence: { ...first.evidence, sha256: "0".repeat(64) } },
    { ...second, evidence: { ...second.evidence, byteStart: second.evidence.byteStart + 1 } },
  ] });
  assert.equal(wrong.correct, 2);
  assert.equal(wrong.verified, 0);
  assert.equal(wrong.unexpected, 0);
  assert.equal(wrong.passed, false);
  assert.match(wrong.errors[0], /sha-?256|digest/i);
  assert.match(wrong.errors[1], /byte range/i);
});

test("reports missing, duplicate, unexpected and malformed claims without extra credit", async (t) => {
  const directory = await fixture(t);
  const first = byteClaim(task.expected[0]);
  const result = await scoreAnswer(directory, task, { claims: [
    first, first, { ...first, specifier: "./unrelated.js" }, null,
  ] });
  assert.equal(result.expected, 2);
  assert.equal(result.reported, 4);
  assert.equal(result.correct, 1);
  assert.equal(result.verified, 1);
  assert.equal(result.unexpected, 3);
  assert.equal(result.passed, false);
  assert.match(result.errors.join("\n"), /duplicate claim/i);
  assert.match(result.errors.join("\n"), /unexpected claim/i);
  assert.match(result.errors.join("\n"), /malformed claim/i);
  assert.match(result.errors.join("\n"), /missing claim/i);
});

test("matches exact occurrences before using claims with wrong ranges", async (t) => {
  const directory = await fixture(t);
  const secondPrefix = "export const repeat = () => ";
  const secondStart = Buffer.byteLength(content + secondPrefix);
  const repeatedSource = `${content}${secondPrefix}${literal};\r\n`;
  await writeFile(join(directory, "entry.js"), repeatedSource);
  const digest = createHash("sha256").update(repeatedSource).digest("hex");
  const first = task.expected[0];
  const other = { ...first, byteStart: secondStart, byteEnd: secondStart + Buffer.byteLength(literal) };
  const repeated = { ...task, expected: [first, other] };
  const badRange = byteClaim({ ...other, byteStart: other.byteStart + 1 }, digest);
  const result = await scoreAnswer(directory, repeated, { claims: [badRange, byteClaim(first, digest)] });
  assert.equal(result.correct, 2);
  assert.equal(result.verified, 1);
  assert.equal(result.unexpected, 0);
  assert.equal(result.passed, false);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /byte range/i);
});
