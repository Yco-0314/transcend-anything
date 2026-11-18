import assert from "node:assert/strict";
import { test } from "node:test";
import { executeImprovement } from "../src/improvement-domains.ts";
import { collectionEditKinds, proposedCollectionSources } from "../src/javascript-source.ts";

test("front-window edits preserve the receiver, comments and actual slice call", async () => {
  const source = `export function pick(rows) {
    const undefined = 7;
    return rows.filter(x => x.ok).map(x => x.id) /* receiver */ .slice(0, /* size */ 1,);
  }`;
  const edits = proposedCollectionSources(source);
  assert.deepEqual(edits.map((e) => e.kind), collectionEditKinds);
  assert.deepEqual(edits.map((e) => e.source), ["void 0", "2", "0"].map(value =>
    source.replace("/* size */ 1", "/* size */ " + value)));
  const input = [true, false, true, true].map((ok, id) => ({ ok, id }));
  assert.deepEqual(await Promise.all(edits.map(e => executeImprovement("coding", { source: e.source, entrypoint: "pick" }, input))),
    [[0, 2, 3], [0, 2], []]);
});

test("the suffix of size one narrows to no items even with a trailing comma", async () => {
  const source = "export const pick = rows => rows.slice(- /* n */ 1,);";
  const widened = proposedCollectionSources(source, 2, ["one-fewer-item", "one-more-item"]);
  assert.deepEqual(widened.map((e) => e.kind), ["one-fewer-item", "one-more-item"]);
  for (const rows of [[], [1], [1, 2, 3]]) {
    assert.deepEqual(await executeImprovement("coding", { source: widened[0].source, entrypoint: "pick" }, rows), []);
    assert.deepEqual(await executeImprovement("coding", { source: widened[1].source, entrypoint: "pick" }, rows), rows.slice(-2));
  }
  assert.deepEqual(await executeImprovement("coding", { source: proposedCollectionSources(source, 1)[0].source,
    entrypoint: "pick" }, [3, 2, 1]), [3, 2, 1]);
});

test("only executed ordinary call sites with one bounded literal window are proposed", () => {
  const decoys = [
    'const a = "rows.slice(0, 1)";',
    'const b = /rows.slice(0,1)\\/text/;',
    'const c = `template rows.slice(0,1)`;',
    '// rows.slice(0,1)',
    '/* rows.slice(-2) */',
    'const d = rows?.slice(0,1), e = rows.slice?.(0,1), f = rows["slice"](0,1);',
    'const g = rows.slice(0, 1 + 1), h = rows.slice(2, 5), i = rows.slice(-2, -1);',
    'const j = new rows.slice(0,1), k = rows.slice(0, 1n), l = rows.slice(0, 3.5);',
    'const m = rows.slice(-getSize()), n = rows.slice.call(rows, 0, 1);',
  ].join("\n");
  assert.deepEqual(proposedCollectionSources(decoys), []);
  const source = decoys + '\nexport const declaration = `text .slice(0,1) ${rows.slice(0, 0x10)}`;';
  assert.deepEqual(proposedCollectionSources(source, 1)[0].source, source.replace('0x10', 'void 0'));
});

test("kind preference, source order and budget determine which candidate is tried", () => {
  const source = "export const inspect = (a,b) => ({ a: a.slice(0,1), b: b.slice(-1) });";
  const edits = proposedCollectionSources(source, 3, ["one-more-item", "one-more-item"]);
  assert.deepEqual(edits.map(e => e.kind), ["one-more-item", "one-more-item", "all-items"]);
  assert.deepEqual(edits.map(e => e.source), [source.replace("0,1", "0,2"), source.replace("-1", "-2"),
    source.replace("0,1", "0,void 0")]);
  assert.throws(() => proposedCollectionSources(source, 0), /budget/i);
  assert.deepEqual(proposedCollectionSources('export const pick = x => x.slice(0,1'), []);
});
