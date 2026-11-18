import type { Rule } from "./learned-rule-search.ts";

function choice(rule: Rule, feature: string, value: number) {
  if (rule.kind === "baseline" || rule.feature !== feature) return "baseline";
  const matches = rule.operator === "<=" ? value <= rule.cutoff : value >= rule.cutoff;
  return matches ? "alternative" : "baseline";
}

export function compareRuleChoices(parent: Rule, child: Rule, features: readonly string[]) {
  // With different features, leaving the other feature missing isolates either rule.
  // On the same feature a choice can change only at a cutoff or its integer neighbor.
  for (const rule of [parent, child]) {
    if (rule.kind === "baseline") continue;
    for (const value of [rule.cutoff, rule.cutoff - 1, rule.cutoff + 1]) {
      if (!Number.isSafeInteger(value)) continue;
      const before = choice(parent, rule.feature, value);
      const after = choice(child, rule.feature, value);
      if (before !== after) {
        const input = Object.fromEntries(features.map(name => [name, name === rule.feature ? value : null]));
        return { status: "changed" as const, witness: { features: input, parent: before, child: after } };
      }
    }
  }
  return { status: "equivalent" as const, witness: null };
}
