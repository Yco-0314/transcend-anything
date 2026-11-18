import assert from "node:assert/strict";
import { SourceMap } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import { observeSourceMap } from "../src/artifact-source-map.ts";

function observe(map: unknown) {
  return observeSourceMap(Buffer.from(JSON.stringify(map)));
}

function regular(fields: Record<string, unknown> = {}) {
  return { version: 3, sources: [], mappings: "", ...fields };
}

function section(line: number, column: number, map: unknown) {
  return { offset: { line, column }, map };
}

function positionFields(result: ReturnType<typeof observeSourceMap>) {
  return result.mappings.map((entry) => [
    entry.mapIndex, entry.generatedLine, entry.generatedColumn, entry.sourceIndex,
    entry.originalLine, entry.originalColumn, entry.nameIndex,
  ]);
}

test("regular source maps preserve raw metadata, signed deltas and unmapped positions", () => {
  const result = observe(regular({
    file: "bundle.js",
    sourceRoot: "https://example.invalid/raw/",
    sources: ["../a.ts", null],
    sourcesContent: ["owned source text", null],
    names: ["first", "second"],
    ignoreList: [1],
    x_google_ignoreList: [0],
    mappings: "AAAAA,I,KCEIC;;CDDHD",
  }));
  assert.equal(result.status, "observed");
  assert.equal(result.kind, "regular");
  assert.equal(result.file, "bundle.js");
  assert.deepEqual(result.maps, [{
    sectionPath: [], offset: { line: 0, column: 0 }, kind: "regular", file: "bundle.js",
    sourceRoot: "https://example.invalid/raw/",
    sources: [
      { source: "../a.ts", hasEmbeddedContent: true, ignored: false },
      { source: null, hasEmbeddedContent: false, ignored: true },
    ],
    names: ["first", "second"],
  }]);
  assert.deepEqual(positionFields(result), [
    [0, 0, 0, 0, 0, 0, 0],
    [0, 0, 4, null, null, null, null],
    [0, 0, 9, 1, 2, 4, 1],
    [0, 2, 1, 0, 1, 1, 0],
  ]);
  assert.equal(JSON.stringify(result).includes("owned source text"), false);
});

test("nested inline index sections compose columns only on each first line", () => {
  const leaf = regular({ file: "piece.js", sources: ["same.ts"], mappings: "EAAA;CAAC" });
  const result = observe({
    version: 3, file: "bundle.js", sections: [
      section(2, 10, { version: 3, sections: [section(0, 3, leaf), section(2, 5, leaf)] }),
      section(7, 9, regular({ sources: ["same.ts"], mappings: "AAAA", x_google_ignoreList: [0] })),
    ],
  });
  assert.equal(result.status, "observed");
  assert.equal(result.kind, "index");
  assert.deepEqual(result.maps.map(({ sectionPath, kind, offset, file }) => [sectionPath, kind, offset, file]), [
    [[], "index", { line: 0, column: 0 }, "bundle.js"],
    [[0], "index", { line: 2, column: 10 }, null],
    [[0, 0], "regular", { line: 2, column: 13 }, "piece.js"],
    [[0, 1], "regular", { line: 4, column: 5 }, "piece.js"],
    [[1], "regular", { line: 7, column: 9 }, null],
  ]);
  assert.deepEqual(positionFields(result), [
    [2, 2, 15, 0, 0, 0, null], [2, 3, 1, 0, 0, 1, null],
    [3, 4, 7, 0, 0, 0, null], [3, 5, 1, 0, 0, 1, null],
    [4, 7, 9, 0, 0, 0, null],
  ]);
  assert.deepEqual(result.maps[4].sources, [
    { source: "same.ts", hasEmbeddedContent: false, ignored: true },
  ]);
});

test("TypeScript-emitted source map coordinates match Node's native decoder", () => {
  const source = 'export const label: string = "owned 🧵";\nexport const width = (s: string) => s.length + label.length;\n';
  const { sourceMapText } = ts.transpileModule(source, {
    fileName: "owned.ts",
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, sourceMap: true, inlineSources: true },
  });
  assert.ok(sourceMapText);
  const payload = JSON.parse(sourceMapText);
  const oracle = new SourceMap(payload);
  const result = observeSourceMap(Buffer.from(sourceMapText));
  assert.equal(result.status, "observed");
  const expected = [];
  for (let line = 0; line < 2; line++) {
    for (let column = 0; column <= 100; column++) {
      const entry = oracle.findEntry(line, column);
      if (entry.generatedLine === line && entry.generatedColumn === column) {
        expected.push([0, line, column, payload.sources.indexOf(entry.originalSource),
          entry.originalLine, entry.originalColumn, entry.name == null ? null : payload.names.indexOf(entry.name)]);
      }
    }
  }
  assert.ok(expected.length >= 15);
  assert.deepEqual(positionFields(result), expected);
  assert.equal(result.maps[0].sources[0].hasEmbeddedContent, true);
});

test("mapping indexes preserve equal positions and report valid signed 32-bit endpoints", () => {
  const result = observe(regular({ mappings: "+/////D,+/////D,B,A" }));
  assert.equal(result.status, "observed");
  assert.deepEqual(result.mappings.map(({ generatedColumn }) => generatedColumn),
    [2147483646, 2147483646, 2147483647, 4294967294]);
});

test("source map input recognizes valid empty data and reports damaged declarations", () => {
  assert.equal(observe(regular()).status, "observed");
  assert.equal(observe({ version: 3, sections: [] }).status, "observed");
  assert.equal(observe({ version: 3, sources: 1, mappings: "A" }).status, "partial");
  assert.equal(observe({ version: 2, sources: [], mappings: "A" }).status, "partial");
  assert.equal(observe({ irrelevant: true }).status, "unrecognized");
  assert.equal(observeSourceMap(Buffer.from([0xc0, 0xaf])).status, "unrecognized");
  assert.equal(observeSourceMap(Buffer.from("{")).status, "unrecognized");
});

test("malformed mappings retain the decoded prefix and report the original failure", () => {
  for (const [tail, reason] of [
    [",", /empty segment/u],
    [",A,,A", /empty segment/u],
    [",AA", /segment field count/u],
    [",A!", /VLQ/u],
    [",g", /VLQ/u],
    [",ggggggE", /VLQ/u],
    [",ADAA", /original position/u],
    [",AAAAD", /name index/u],
    [",D", /generated position/u],
  ] as const) {
    const result = observe(regular({ sources: ["owned.ts"], names: ["owned"], mappings: "AAAA" + tail }));
    assert.equal(result.status, "partial", tail);
    assert.match(result.reason, reason, tail);
    assert.equal(result.mappings[0].originalLine, 0, tail);
  }
});

test("invalid, overlapping and external sections signal limited coverage", () => {
  const result = observe({
    version: 3, sections: [
      section(0, 0, regular({ mappings: "A;;A" })),
      section(1, 0, regular({ mappings: "A" })),
      { offset: { line: 3, column: 0 }, url: "file:///never/read" },
      section(4, 0, regular({ mappings: "A" })),
      section(-1, 0, regular({ mappings: "A" })),
    ],
  });
  assert.equal(result.status, "partial");
  assert.match(result.reason, /overlap/u);
  assert.match(result.reason, /external/u);
  assert.match(result.reason, /section offset/u);
  assert.deepEqual(result.mappings.map(({ generatedLine }) => generatedLine), [0, 2, 4]);
  assert.equal(JSON.stringify(result).includes("file:///never/read"), false);
});

test("global mapping, map, label, depth and input budgets produce explicit partial results", () => {
  const manyMappings = observe(regular({ mappings: Array(16385).fill("A").join(",") }));
  assert.equal(manyMappings.status, "partial");
  assert.match(manyMappings.reason, /mapping limit/u);
  assert.equal(manyMappings.mappings.length, 16384);

  const manyMaps = observe({ version: 3, sections: Array.from({ length: 1024 }, (_, index) => section(index, 0, regular())) });
  assert.equal(manyMaps.status, "partial");
  assert.match(manyMaps.reason, /map record limit/u);
  assert.equal(manyMaps.maps.length, 1024);

  const longLabel = observe(regular({ sources: ["线".repeat(350)], mappings: "AAAA" }));
  assert.equal(longLabel.status, "partial");
  assert.match(longLabel.reason, /label limit/u);

  let nested: object = regular({ mappings: "A" });
  for (let i = 0; i < 17; i++) nested = { version: 3, sections: [section(0, 0, nested)] };
  const deep = observe(nested);
  assert.equal(deep.status, "partial");
  assert.match(deep.reason, /depth limit/u);

  const large = observeSourceMap(Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.equal(large.status, "partial");
  assert.match(large.reason, /byte limit/u);
});

test("section boundaries reject coincident mappings but permit empty preceding sections", () => {
  const atBoundary = observe({
    version: 3, sections: [section(0, 0, regular({ mappings: "A;C" })), section(1, 1, regular({ mappings: "A" }))],
  });
  assert.equal(atBoundary.status, "partial");
  assert.match(atBoundary.reason, /overlap/u);
  assert.deepEqual(positionFields(atBoundary), [
    [1, 0, 0, null, null, null, null],
    [1, 1, 1, null, null, null, null],
  ]);

  const afterEmpty = observe({
    version: 3, sections: [section(0, 3, regular()), section(0, 3, regular({ mappings: "A" }))],
  });
  assert.equal(afterEmpty.status, "observed");
  assert.deepEqual(positionFields(afterEmpty), [[2, 0, 3, null, null, null, null]]);
});
