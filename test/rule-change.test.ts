import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRuleChoices } from "../src/rule-change.ts";
import type { Rule } from "../src/learned-rule-search.ts";

test("a change receipt distinguishes equivalent spellings from a change that only occurs on a boundary or missing field", () => {
  const min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER;
  const features = ["density", "__proto__"];
  const cutoffs = [min, min + 1, -2, 0, 1, max - 1, max];
  const values = [null, min, min + 1, min + 2, -3, -2, -1, 0, 1, 2, max - 2, max - 1, max];
  const rules: Rule[] = [{ kind: "baseline" }];
  for (const feature of features) for (const operator of ["<=", ">="] as const) for (const cutoff of cutoffs) {
    rules.push({ kind: "threshold", feature, operator, cutoff });
  }
  const inputs = values.flatMap(x => values.map(y => Object.fromEntries([[features[0], x], [features[1], y]])));
  function route(rule: Rule, row: Record<string, number | null>) {
    if (rule.kind === "baseline") return "baseline";
    const x = row[rule.feature];
    if (x === null) return "baseline";
    return (rule.operator === "<=" ? x <= rule.cutoff : x >= rule.cutoff) ? "alternative" : "baseline";
  }
  for (const parent of rules) for (const child of rules) {
    const result = compareRuleChoices(parent, child, features);
    const changed = inputs.some(row => route(parent, row) !== route(child, row));
    assert.equal(result.status, changed ? "changed" : "equivalent");
    if (result.witness) {
      assert.ok(changed);
      assert.deepEqual(Object.keys(result.witness.features), features);
      assert.equal(result.witness.parent, route(parent, result.witness.features));
      assert.equal(result.witness.child, route(child, result.witness.features));
      assert.notEqual(result.witness.parent, result.witness.child);
    } else assert.equal(changed, false);
  }
});
