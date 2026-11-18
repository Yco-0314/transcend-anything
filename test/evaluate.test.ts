import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { evaluate } from "../src/evaluate.ts";
import type { Analyze } from "../src/evaluate.ts";
import type { Edge } from "../src/types.ts";

const baseline = { namedReexports: false };
const candidate = { namedReexports: true };
const subject = {
  kind: "named-reexport",
  file: "entry.js",
  specifier: "./format.js",
  imported: "format",
  exported: "format",
  source: 'export { format } from "./format.js";',
} as const;
const regressionCase = {
  kind: "import",
  file: "entry.js",
  specifier: "./format.js",
  imported: "format",
  exported: null,
  source: 'import { format } from "./format.js";',
} as const;
const prefix = "// 文\n";
const sourceStart = Buffer.byteLength(prefix);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function createSuite(t: TestContext, holdout: {
  expected?: (Omit<Edge, "evidence"> & { source: string; byteStart?: number; byteEnd?: number })[];
  expectedUnknowns?: { file: string; reason: string; source: string; byteStart?: number }[];
  extraSource?: string;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "transcend-evaluate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases = [
    { id: "reexport", suite: "development", directory: "reexport", expected: [subject] },
    {
      id: "import",
      suite: "holdout",
      directory: "import",
      expected: holdout.expected ?? [regressionCase],
      expectedUnknowns: holdout.expectedUnknowns,
    },
  ];
  await mkdir(join(root, "reexport"));
  await mkdir(join(root, "import"));
  await writeFile(join(root, "reexport", "entry.js"), `${prefix}${subject.source}\n`);
  await writeFile(join(root, "import", "entry.js"), `${prefix}${regressionCase.source}\n${holdout.extraSource ?? ""}`);
  const manifest = Buffer.from(JSON.stringify(cases));
  await writeFile(join(root, "cases.json"), manifest);
  return { root, manifest };
}

async function observedEdge(directory: string): Promise<Edge> {
  const expected = basename(directory) === "reexport" ? subject : regressionCase;
  const bytes = await readFile(join(directory, expected.file));
  const { source, ...edge } = expected;
  return {
    ...edge,
    evidence: {
      sha256: sha256(bytes),
      byteStart: sourceStart,
      byteEnd: Buffer.byteLength(prefix + source),
    },
  };
}

const accurate: Analyze = async (directory, policy) => ({
  provider: "test",
  edges: basename(directory) === "reexport" && !policy.namedReexports
    ? []
    : [await observedEdge(directory)],
});

test("accepts a repaired case with zero regressions", async (t) => {
  const { root, manifest } = await createSuite(t);
  const result = await evaluate(root, accurate, baseline, candidate);
  assert.equal(result.eligible, true);
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 0);
  assert.equal(result.casesSha256, sha256(manifest));
  assert.deepEqual(result.baseline.map(({ id, suite, pass }) => ({ id, suite, pass })), [
    { id: "reexport", suite: "development", pass: false },
    { id: "import", suite: "holdout", pass: true },
  ]);
  assert.match(result.baseline[0].errors[0], /Missing edge/);
  const { source, ...facts } = subject;
  assert.deepEqual(result.baseline[0].assertionFailures.map(({ assertion }) => assertion),
    ["fact", "digest", "source"].map((check) => `edge ${JSON.stringify(facts)} ${check}`));
  assert.deepEqual(result.candidate.map(({ pass, errors }) => ({ pass, errors })), [
    { pass: true, errors: [] },
    { pass: true, errors: [] },
  ]);
  assert.equal(result.baseline[0].inputSha256, result.candidate[0].inputSha256);
  assert.match(result.baseline[0].inputSha256, /^[0-9a-f]{64}$/);
});

test("compares two analyzers under the same policy", async (t) => {
  const { root } = await createSuite(t);
  const analyzeBaseline: Analyze = async (directory, policy) => {
    assert.deepEqual(policy, candidate);
    return basename(directory) === "reexport"
      ? { provider: "test", edges: [] }
      : accurate(directory, policy);
  };
  const result = await evaluate(root, analyzeBaseline, candidate, candidate, undefined, accurate);
  assert.equal(result.baseline[0].pass, false);
  assert.equal(result.candidate[0].pass, true);
  assert.equal(result.improvements, 1);
  assert.equal(result.assertionRegressions, 0);
  assert.equal(result.eligible, true);
});

test("rejects a candidate that repairs one case and regresses another", async (t) => {
  const { root } = await createSuite(t);
  const analyzer: Analyze = (directory, policy) =>
    basename(directory) === "import" && policy.namedReexports
      ? Promise.resolve({ provider: "test", edges: [] })
      : accurate(directory, policy);
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.eligible, false);
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 1);
});

test("rejects a candidate with the same case outcomes", async (t) => {
  const { root } = await createSuite(t);
  const result = await evaluate(root, accurate, baseline, baseline);
  assert.equal(result.eligible, false);
  assert.equal(result.improvements, 0);
  assert.equal(result.regressions, 0);
  assert.deepEqual(result.baseline, result.candidate);
});

test("rejects forged evidence, duplicate edges, and extra edges", async (t) => {
  const { root } = await createSuite(t);
  const analyzer: Analyze = async (directory, policy) => {
    const original = await accurate(directory, policy);
    if (!policy.namedReexports || basename(directory) !== "import") return original;
    const edge = original.edges[0];
    return {
      provider: original.provider,
      edges: [
        { ...edge, evidence: { ...edge.evidence, sha256: "0".repeat(64), byteStart: prefix.length } },
        edge,
        { ...edge, imported: "unexpected" },
      ],
    };
  };
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.candidate[1].pass, false);
  const errors = result.candidate[1].errors.join("\n");
  assert.match(errors, /digest/);
  assert.match(errors, /source slice/);
  assert.match(errors, /Duplicate edge/);
  assert.match(errors, /Unexpected edge/);
});

test("does not count a baseline analysis failure as an improvement", async (t) => {
  const { root } = await createSuite(t);
  const analyzer: Analyze = async (directory, policy) => {
    if (basename(directory) === "reexport" && !policy.namedReexports) {
      throw new Error("Timed out");
    }
    return accurate(directory, policy);
  };
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.baseline[0].status, "invalid");
  assert.match(result.baseline[0].errors[0], /Timed out/);
  assert.equal(result.candidate[0].status, "passing");
  assert.equal(result.improvements, 0);
  assert.equal(result.regressions, 0);
  assert.equal(result.valid, false);
  assert.equal(result.eligible, false);
});

test("blocks eligibility when a candidate analysis fails in another case", async (t) => {
  const { root } = await createSuite(t);
  const analyzer: Analyze = async (directory, policy) => {
    if (basename(directory) === "import" && policy.namedReexports) {
      throw new Error("Timed out");
    }
    return { ...await accurate(directory, policy), sourceEvidenceId: "ev_example" };
  };
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.baseline[0].status, "failing");
  assert.equal(result.baseline[0].sourceEvidenceId, "ev_example");
  assert.equal(result.candidate[0].sourceEvidenceId, "ev_example");
  assert.equal(result.candidate[1].status, "invalid");
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 0);
  assert.equal(result.valid, false);
  assert.equal(result.eligible, false);
});

test("blocks loss of a verified edge in a case that already fails", async (t) => {
  const { root } = await createSuite(t, {
    expected: [regressionCase, subject],
    extraSource: `${subject.source}\n`,
  });
  const analyzer: Analyze = (directory, policy) =>
    basename(directory) === "import" && policy.namedReexports
      ? Promise.resolve({ provider: "test", edges: [] })
      : accurate(directory, policy);
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.baseline[1].status, "failing");
  assert.equal(result.candidate[1].status, "failing");
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 0);
  assert.equal(result.eligible, false);
  assert.ok(result.assertionRegressions > 0);
  assert.ok(result.regressedAssertions.some(({ id, error }) => id === "import" && error.includes("Missing edge")));
});

test("blocks an unexpected edge added to a case that already fails", async (t) => {
  const { root } = await createSuite(t, {
    expected: [regressionCase, subject],
    extraSource: `${subject.source}\n`,
  });
  const analyzer: Analyze = async (directory, policy) => {
    const original = await accurate(directory, policy);
    if (basename(directory) !== "import" || !policy.namedReexports) return original;
    return { ...original, edges: [...original.edges, { ...original.edges[0], imported: "extra" }] };
  };
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.baseline[1].status, "failing");
  assert.equal(result.candidate[1].status, "failing");
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 0);
  assert.equal(result.eligible, false);
  assert.equal(result.assertionRegressions, 1);
  assert.match(result.regressedAssertions[0].error, /Unexpected edge/);
});

test("blocks dropping a required dynamic-import unknown in a case that already fails", async (t) => {
  const source = "import(name)";
  const expectedUnknown = {
    file: "entry.js",
    reason: "dynamic-import-target",
    source,
    byteStart: Buffer.byteLength(`${prefix}${regressionCase.source}\n`),
  };
  const { root } = await createSuite(t, {
    expected: [regressionCase, subject],
    expectedUnknowns: [expectedUnknown],
    extraSource: `${source};\n${subject.source}\n`,
  });
  const analyzer: Analyze = async (directory, policy) => {
    const original = await accurate(directory, policy);
    if (basename(directory) !== "import" || policy.namedReexports) return original;
    const { file, reason, byteStart } = expectedUnknown;
    return {
      ...original,
      unknowns: [{
        file,
        reason,
        evidence: {
          sha256: original.edges[0].evidence.sha256,
          byteStart,
          byteEnd: byteStart + Buffer.byteLength(source),
        },
      }],
    };
  };
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.baseline[1].status, "failing");
  assert.equal(result.candidate[1].status, "failing");
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 0);
  assert.ok(result.assertionRegressions > 0);
  for (const failure of result.regressedAssertions) {
    assert.equal(failure.id, "import");
    assert.match(failure.error, /Missing unknown/);
  }
  assert.equal(result.eligible, false);
});

test("rejects matching source text at the wrong byte offset", async (t) => {
  const { root } = await createSuite(t, {
    expected: [{ ...regressionCase, byteStart: sourceStart }, subject],
    extraSource: `// ${regressionCase.source}\n${subject.source}\n`,
  });
  const analyzer: Analyze = async (directory, policy) => {
    const original = await accurate(directory, policy);
    if (basename(directory) !== "import" || !policy.namedReexports) return original;
    const edge = original.edges[0];
    const byteStart = Buffer.byteLength(`${prefix}${regressionCase.source}\n// `);
    return {
      ...original,
      edges: [{
        ...edge,
        evidence: {
          ...edge.evidence,
          byteStart,
          byteEnd: byteStart + Buffer.byteLength(regressionCase.source),
        },
      }],
    };
  };
  const result = await evaluate(root, analyzer, baseline, candidate);
  assert.equal(result.baseline[1].status, "failing");
  assert.equal(result.candidate[1].status, "failing");
  assert.equal(result.regressions, 0);
  assert.equal(result.assertionRegressions, 1);
  assert.match(result.regressedAssertions[0].error, /byte range/);
  assert.equal(result.eligible, false);
});

const repeatedImport = {
  kind: "dynamic-import", file: "entry.js", specifier: "./format.js", imported: null, exported: null,
} as const;
const repeatedSource = 'import("./format.js")';
const repeatedLine = `${repeatedSource};\n`;
const firstOccurrence = Buffer.byteLength(`${prefix}${regressionCase.source}\n`);
const repeatedExpectations = [firstOccurrence, firstOccurrence + Buffer.byteLength(repeatedLine)].map((byteStart) => ({
  ...repeatedImport, source: repeatedSource, byteStart, byteEnd: byteStart + Buffer.byteLength(repeatedSource),
}));

const analyzeRepeatedImports: Analyze = async (directory, policy) => {
  const analysis = await accurate(directory, policy);
  if (basename(directory) !== "import") return analysis;
  const digest = analysis.edges[0].evidence.sha256;
  return {
    ...analysis,
    edges: [...analysis.edges, ...repeatedExpectations.map(({ byteStart, byteEnd }) => ({
      ...repeatedImport, evidence: { sha256: digest, byteStart, byteEnd },
    }))],
  };
};

test("accepts repeated edge facts at distinct exact byte ranges", async (t) => {
  const { root } = await createSuite(t, {
    expected: [regressionCase, ...repeatedExpectations],
    extraSource: repeatedLine.repeat(2),
  });
  const result = await evaluate(root, analyzeRepeatedImports, baseline, candidate);
  assert.equal(result.baseline[1].status, "passing");
  assert.equal(result.candidate[1].status, "passing");
  assert.equal(result.eligible, true);
});

test("blocks a dropped occurrence even when the case already fails", async (t) => {
  const { root } = await createSuite(t, {
    expected: [regressionCase, ...repeatedExpectations, subject],
    extraSource: `${repeatedLine.repeat(2)}${subject.source}\n`,
  });
  const analyzeCandidate: Analyze = async (directory, policy) => {
    const analysis = await analyzeRepeatedImports(directory, policy);
    if (basename(directory) !== "import") return analysis;
    return { ...analysis, edges: analysis.edges.slice(0, -1) };
  };
  const result = await evaluate(root, analyzeRepeatedImports, baseline, candidate, undefined, analyzeCandidate);
  assert.equal(result.baseline[1].status, "failing");
  assert.equal(result.candidate[1].status, "failing");
  assert.equal(result.improvements, 1);
  assert.equal(result.regressions, 0);
  assert.equal(result.assertionRegressions, 3);
  assert.equal(result.eligible, false);
  const { byteStart, byteEnd } = repeatedExpectations[1];
  assert.ok(result.regressedAssertions.every(({ id, error }) =>
    id === "import" && error.includes("Missing edge") && error.includes(JSON.stringify([byteStart, byteEnd]))));
});

test("rejects duplicate or ambiguous repeated edge expectations", async (t) => {
  const [first, second] = repeatedExpectations;
  for (const { expectation, error } of [
    { expectation: first, error: /Duplicate expected edge/ },
    { expectation: { ...second, byteEnd: undefined }, error: /Ambiguous expected edge/ },
  ]) {
    const { root } = await createSuite(t, {
      expected: [regressionCase, first, expectation],
      extraSource: repeatedLine.repeat(2),
    });
    const result = await evaluate(root, analyzeRepeatedImports, baseline, candidate);
    assert.equal(result.valid, false);
    assert.equal(result.eligible, false);
    assert.match(result.baseline[1].errors[0], error);
  }
});

for (const withOffsets of [true, false]) {
  test(`attributes a partially verified unknown by ${withOffsets ? "byte offset" : "source text"}`, async (t) => {
    const firstSource = "import(name)";
    const secondSource = withOffsets ? firstSource : "import(otherName)";
    const firstStart = Buffer.byteLength(`${prefix}${regressionCase.source}\n`);
    const secondStart = firstStart + Buffer.byteLength(`${firstSource};\n`);
    const unknown = { file: "entry.js", reason: "dynamic-import-target" };
    const { root } = await createSuite(t, {
      expectedUnknowns: [
        { ...unknown, source: firstSource, ...(withOffsets ? { byteStart: firstStart } : {}) },
        { ...unknown, source: secondSource, ...(withOffsets ? { byteStart: secondStart } : {}) },
      ],
      extraSource: `${firstSource};\n${secondSource};\n`,
    });
    const analyzer: Analyze = async (directory, policy) => {
      const original = await accurate(directory, policy);
      if (basename(directory) !== "import") return original;
      return {
        ...original,
        unknowns: [{
          ...unknown,
          evidence: {
            sha256: policy.namedReexports ? original.edges[0].evidence.sha256 : "0".repeat(64),
            byteStart: secondStart,
            byteEnd: secondStart + Buffer.byteLength(secondSource),
          },
        }],
      };
    };
    const result = await evaluate(root, analyzer, baseline, candidate);
    assert.equal(result.baseline[1].status, "failing");
    assert.equal(result.candidate[1].status, "failing");
    assert.equal(result.assertionRegressions, 0);
    assert.equal(result.eligible, true);
  });
}
