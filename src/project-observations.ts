import type { Analysis, Edge, EvidenceFacts, Policy } from "./types.ts";

export function projectObservations(facts: EvidenceFacts, policy: Policy): Analysis {
  const edges: Edge[] = [];
  const unknowns: NonNullable<Analysis["unknowns"]> = [];

  for (const { kind, file, specifier, imported, exported, evidence } of facts.links) {
    if (kind === "dynamic-import") {
      if (specifier === null) {
        unknowns.push({ file, reason: "dynamic-import-target", evidence });
      }
      continue;
    }
    if (kind === "named-reexport" && !policy.namedReexports) continue;
    if (specifier === null || imported === null) continue;
    edges.push({ kind, file, specifier, imported, exported, evidence });
  }

  return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
}
