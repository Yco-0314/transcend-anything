import {
  validateImprovementArtifact, workflowRoutingFeatures, type DataQualityArtifactV1, type ImprovementDomain,
} from "./improvement-domains.ts";
import { capturedArtifactSource, inputIdentity, linkageSourceProjection } from "./improvement-identity.ts";

type Round = { kind: ImprovementDomain; candidates: Record<string, unknown>; developmentCases: unknown[]; cases: unknown[] };
type QualityRow = { id: string; fields: Set<string>; values: [string, unknown][] };

function qualityFields(candidates: Record<string, unknown>) {
  const fields = new Set<string>();
  for (const candidate of Object.values(candidates)) {
    try {
      validateImprovementArtifact("data-quality", candidate);
    } catch {
      // Invalid policies can still incur trial errors, but cannot establish observable input fields.
      continue;
    }
    for (const { field } of (candidate as DataQualityArtifactV1).checks) fields.add(field);
  }
  if (fields.size === 0) throw new Error("Data quality cohorts require at least one valid candidate.");
  return fields;
}

function reused(id: string): never {
  throw new Error(`Improvement learning case cohort reused: ${id}.`);
}

function validateLinkageRounds(rounds: readonly Round[]) {
  const linkage = rounds.filter(round => round.kind === "record-linkage");
  if (!linkage.length) return;
  const artifacts = [];
  for (const round of linkage) {
    const valid = Object.values(round.candidates).filter(candidate => {
      try {
        validateImprovementArtifact("record-linkage", candidate);
        return true;
      } catch {
        return false;
      }
    });
    if (!valid.length) throw new Error("Record-linkage cohorts need a valid candidate identity policy in every round.");
    artifacts.push(...valid);
  }
  // All rows come from the same declared source namespace. A row may expose its
  // identity as a focal key in one round and as a member of a detail pool in another.
  const project = linkageSourceProjection(artifacts);
  const seen = new Set<string>();
  for (const round of linkage) {
    for (const { id, input } of [...round.developmentCases, ...round.cases] as { id: string; input: unknown }[]) {
      const keys = project(input);
      if (!keys.size) throw new Error("Record-linkage cohorts need identifiable input evidence: " + id);
      for (const key of keys) {
        if (seen.has(key)) reused(id);
        seen.add(key);
      }
    }
  }
}

/** Called after packet and case validation. Each quality pair must differ as viewed by both rounds. */
export function validateLearningCohorts(rounds: readonly Round[]) {
  validateLinkageRounds(rounds);
  const seen = new Set<string>();
  const codingFiles = new Set<string>();
  const moduleImages = new Set<string>();
  const projections = new Map<string, Set<string>>();
  const qualityRows: QualityRow[] = [];
  for (const round of rounds) {
    if (round.kind === "record-linkage") continue;
    let fields: Set<string> | undefined;
    if (round.kind === "data-quality") {
      const declared = qualityFields(round.candidates);
      const key = JSON.stringify([...declared].sort());
      fields = projections.get(key) ?? declared;
      projections.set(key, fields);
    }
    for (const { id, input } of [...round.developmentCases, ...round.cases] as { id: string; input: unknown }[]) {
      if (fields) {
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Data quality input must be a JSON record.");
        qualityRows.push({ id, fields, values: Object.entries(input) });
      } else {
        if (round.kind === "coding") {
          const source = capturedArtifactSource(input);
          if (source) {
            if (moduleImages.has(source.file) || (source.moduleImage &&
              (codingFiles.has(source.moduleImage) || moduleImages.has(source.moduleImage) || codingFiles.has(source.file)))) reused(id);
            codingFiles.add(source.file);
            if (source.moduleImage) {
              moduleImages.add(source.file);
              moduleImages.add(source.moduleImage);
            }
          }
        }
        const key = inputIdentity([round.kind, round.kind === "workflow" ? workflowRoutingFeatures(input) : input]);
        if (seen.has(key)) reused(id);
        seen.add(key);
      }
    }
  }

  // One linear scan per distinct declaration (at most one per round), with a single index live at a time.
  for (const fields of projections.values()) {
    const seenInScope = new Map<string, boolean>();
    for (const row of qualityRows) {
      const key = inputIdentity(Object.fromEntries(row.values.filter(([name]) => fields.has(name))));
      const own = row.fields === fields;
      const previous = seenInScope.get(key);
      if (previous !== undefined && (own || previous)) reused(row.id);
      seenInScope.set(key, own);
    }
  }
}
