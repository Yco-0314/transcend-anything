import test from "node:test";
import assert from "node:assert/strict";
import { findSeparatingMarker } from "../src/field-map-marker.ts";

const inputs = ["a","b","c"];
const literals = [null,...inputs].flatMap(input => [false,true].map(inverted => ({input,inverted})));
const pairs = literals.flatMap(first => literals.map(second => [first,second]));
const bits = Array.from({length:8}, (_,i)=>i.toString(2).padStart(3,"0"));
function outcomes(models: typeof pairs, word: string) {
  return models.map(model => model.map(rule => Number((rule.input === null ? false : word[inputs.indexOf(rule.input)] === "1") !== rule.inverted)).join(""));
}
test("one-measurement synthesis agrees with independently enumerated possible inputs", () => {
  let random = 919119;
  function next() { random = (Math.imul(random,1664525) + 1013904223) >>> 0; return random; }
  for (let round = 0; round < 768; round++) {
    const indices = new Set<number>();
    const count = 2 + next() % 4;
    while (indices.size < count) indices.add((next() >>> 16) % pairs.length);
    const models = [...indices].map(i=>pairs[i]);
    const expected = bits.some(word => new Set(outcomes(models,word)).size === models.length);
    const result = findSeparatingMarker(inputs,models);
    assert.equal(result.status,expected ? "found" : "impossible");
    if (result.input !== null) assert.equal(new Set(outcomes(models,result.input)).size,models.length);
  }
});
test("empty work allowance preserves unresolved status and a single known model requires no query", () => {
  const choices = [[literals[2]],[literals[4]]];
  assert.equal(findSeparatingMarker(inputs,choices,0).status,"search-limit");
  assert.equal(findSeparatingMarker(inputs,[choices[0]]).status,"unneeded");
});
