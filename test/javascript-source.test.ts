import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import * as analysis from "../src/analyze.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function workspace(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ta-javascript-source-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("the TA observer binds exact source bytes for static and nested dynamic syntax", (t) => {
  const directory = workspace(t);
  const source = Buffer.from([
    '\ufeff// 汉字 🧶\r',
    'import defaultValue, { x as local, "string-name" as other } from "./mod\\u002ejs";\r',
    'export { x as first, x as "other-name" } from "./mod.js" with { type: "json" };\r',
    'export { local }; import * as namespace from "./mod.js"; import "./side.js";\r',
    'const result = `${import(/* comment */ "./inside.js")}`;\r',
    'import("./repeat.js"); import("./repeat.js");\r',
    'import(name ?? import("./fallback.js"));\r',
    'import(("./literal.js"), { with: { type: "json" } });\r',
    'import(`./template.js`); import(`./${name}.js`);\r',
  ].join("\n"));
  writeFileSync(join(directory, "entry.mjs"), source);
  const { facts, raw, artifactSha256, bytes } = analysis.observeJavaScript(directory);
  assert.equal(facts.provider, "ta-javascript@1");
  assert.match(facts.sourceEvidenceId, /^ev_[a-f0-9]{64}$/);
  assert.equal(bytes, source.length);
  assert.equal(JSON.parse(raw).artifactSha256, artifactSha256);
  assert.deepEqual(analysis.decodeTaEvidence(directory, raw), facts);
  assert.deepEqual(facts.links.map(({ kind, specifier, imported, exported, evidence }) => {
    assert.equal(evidence.sha256, digest(source));
    return [kind, specifier, imported, exported, source.subarray(evidence.byteStart, evidence.byteEnd).toString()];
  }), [
    ["import", "./mod.js", "default", null, "defaultValue"],
    ["import", "./mod.js", "x", null, "x as local"],
    ["import", "./mod.js", "string-name", null, '"string-name" as other'],
    ["named-reexport", "./mod.js", "x", "first", "x as first"],
    ["named-reexport", "./mod.js", "x", "other-name", 'x as "other-name"'],
    ["dynamic-import", "./inside.js", null, null, 'import(/* comment */ "./inside.js")'],
    ["dynamic-import", "./repeat.js", null, null, 'import("./repeat.js")'],
    ["dynamic-import", "./repeat.js", null, null, 'import("./repeat.js")'],
    ["dynamic-import", null, null, null, 'import(name ?? import("./fallback.js"))'],
    ["dynamic-import", "./fallback.js", null, null, 'import("./fallback.js")'],
    ["dynamic-import", "./literal.js", null, null, 'import(("./literal.js"), { with: { type: "json" } })'],
    ["dynamic-import", "./template.js", null, null, 'import(`./template.js`)'],
    ["dynamic-import", null, null, null, 'import(`./${name}.js`)'],
  ]);
  assert.notEqual(facts.links[6].evidence.byteStart, facts.links[7].evidence.byteStart);
});

test("the TA observer recognizes code amid other uses of the import spelling", (t) => {
  const directory = workspace(t);
  const source = [
    'throw new Error("observation must only compile this source");',
    '/* import("./comment.js") */ const string = `import("./text.js")`;',
    'if (test) /import(foo)/.test(string);',
    'function declaration() {} /import(foo)/.test(string);',
    'const method = { import(a) { return a; }, x: async () => import("./inside.js") };',
    'class C { static import(x) { return x; } }',
    'method.import("./property.js"); method?.import("./optional.js");',
    'const division = 2 / import("./right.js");',
    'const expression = function() {} / import("./after-function-expression.js");',
    'import.meta.url;',
    'const spread = [...import("./spread.js")];',
    'import("./standalone.js")',
    '{ const unrelated = 1; }',
  ].join("\n");
  writeFileSync(join(directory, "entry.js"), source);
  const { facts } = analysis.observeJavaScript(directory);
  assert.deepEqual(facts.links.map(({ specifier }) => specifier), [
    "./inside.js", "./right.js", "./after-function-expression.js", "./spread.js", "./standalone.js",
  ]);
});

test("the retained TA evidence commits the deterministic JS source inventory", async (t) => {
  const directory = workspace(t);
  const copy = workspace(t);
  for (const path of [directory, copy]) {
    mkdirSync(join(path, "nested"));
    writeFileSync(join(path, "nested", "two.cjs"), 'return import("./view.js");\n');
    writeFileSync(join(path, "one.js"), '// no observations\n');
    writeFileSync(join(path, "unrelated.txt"), path);
  }
  const first = analysis.observeJavaScript(directory);
  const second = analysis.observeJavaScript(copy);
  assert.deepEqual(first, second);
  assert.deepEqual(first.facts.links.map(({ file }) => file), ["nested/two.cjs"]);
  const retained = workspace(t);
  const analyzer = analysis.createAnalyzer(retained);
  const observation = analyzer.observe(directory);
  assert.equal(analyzer.observe(directory), observation);
  assert.deepEqual(await observation, first.facts);
  assert.equal(analyzer.metrics.calls, 1);
  assert.equal(readFileSync(join(retained, `${first.facts.sourceEvidenceId}.json`), "utf8"), first.raw);
  writeFileSync(join(directory, "one.js"), '// edited file containing no imports\n');
  assert.throws(() => analysis.decodeTaEvidence(directory, first.raw), /source/i);
  const changed = JSON.parse(first.raw);
  changed.facts.links[0].evidence.byteEnd--;
  assert.throws(() => analysis.decodeTaEvidence(copy, JSON.stringify(changed)), /evidence/i);
});

test("bad JavaScript and unsafe source entries block observation", (t) => {
  const directory = workspace(t);
  const external = workspace(t);
  const path = join(directory, "entry.js");
  writeFileSync(path, 'export const broken = ;\n');
  assert.throws(() => analysis.observeJavaScript(directory), /parse error.*entry\.js/i);
  writeFileSync(path, Buffer.from([0xc3, 0x28]));
  assert.throws(() => analysis.observeJavaScript(directory), /UTF-8.*entry\.js/i);
  writeFileSync(path, '// okay\n');
  writeFileSync(join(external, "external.js"), 'import("./external.js")');
  symlinkSync(join(external, "external.js"), join(directory, "linked.js"));
  assert.throws(() => analysis.observeJavaScript(directory), /regular file.*linked\.js/i);
});

test("the TA observer supports the JavaScript script lexical goal", (t) => {
  const directory = workspace(t);
  writeFileSync(join(directory, "entry.cjs"), [
    '#!/usr/bin/env node',
    '<!-- import("./html-comment.js")',
    '--> import("./html-comment-close.js")',
    'with ({ name: "./inside.js" }) import(name);',
    'const regexp = /[\\/]import(unrelated)/;',
    'return import("./known.js");',
  ].join("\n"));
  const { facts } = analysis.observeJavaScript(directory);
  assert.deepEqual(facts.links.map(({ specifier }) => specifier), [null, "./known.js"]);
});
