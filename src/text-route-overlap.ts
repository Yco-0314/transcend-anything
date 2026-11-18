import { createHash } from "node:crypto";

import type { RouteRow } from "./text-route-input.ts";
import { textFeatures } from "./text-route-runtime.mjs";

function vectorId(terms: string[]): string {
  return createHash("sha256").update(JSON.stringify(terms.sort())).digest("hex");
}

export function textRouteOverlap(training: RouteRow[], tickets: RouteRow[], vocabulary: Set<string>) {
  // Both callers have already validated title-bearing rows through readRouteRows.
  const terms = (row: RouteRow): string[] =>
    textFeatures(row.text, row.topic).filter((term: string) => vocabulary.has(term));
  const learned = new Set<string>();
  for (const row of training) {
    if (typeof row.queue === "string") learned.add(vectorId(terms(row)));
  }

  const seen = new Set<string>();
  let matchedTrainingRows = 0, noKnownTokensRows = 0;
  for (const ticket of tickets) {
    const known = terms(ticket);
    if (known.length === 0) noKnownTokensRows++;
    const id = vectorId(known);
    if (learned.has(id)) matchedTrainingRows++;
    seen.add(id);
  }
  return { matchedTrainingRows, repeatedWithinBatchRows: tickets.length - seen.size,
    distinctPredictionVectors: seen.size, noKnownTokensRows };
}
