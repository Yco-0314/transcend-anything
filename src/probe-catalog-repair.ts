import { digestImprovement as sha } from "./improvement-store.ts";
import { catalogOf, fields, label, limits, list, parse } from "./probe-input.ts";

type RepairStatus = "extended" | "inconsistent" | "incomplete" | "already-covered" | "catalog-limit";
type ProbeAnswer = {probe: string; outcome: string};

/** The caller has verified the independent audit's case and panel and supplies its extended
 * catalog. Earlier paid observations can contradict independent evidence, never replace it. */
export function extendAuditedBehavior(meta: ReturnType<typeof catalogOf>, references: Buffer, candidate: string,
    priorObservations: ProbeAnswer[] = []) {
  label(candidate,"repair candidate");
  const {candidates, probes} = meta.catalog;
  if (candidates.includes(candidate)) throw new Error("Repair candidate ID already exists in this catalog.");
  const r = fields(parse(references,"probe repair references"),["schemaVersion","checksSha256","caseId","source","observations"]);
  if (r.schemaVersion !== 1) throw new Error("Unsupported probe repair reference version.");
  const known = new Map<string,string>();
  const costs = new Map(probes.map(p => [p.id,p.cost]));
  let observedCost = 0;
  for (const value of list(r.observations,0,probes.length,"repair observations")) {
    const a = fields(value,["probe","outcome"]);
    const id = label(a.probe,"observed probe");
    const cost = costs.get(id);
    if (cost === undefined || known.has(id)) throw new Error("Undeclared or repeated probe repair observation.");
    known.set(id,label(a.outcome,"observed outcome",4096));
    observedCost += cost;
  }
  const missingProbeIds = probes.filter(p => !known.has(p.id)).map(p => p.id);
  let conflictingObservations = 0, firstConflict: {probe:string;priorOutcome:string;auditedOutcome:string} | null = null;
  for (const {probe,outcome} of priorObservations) {
    const audited = known.get(probe);
    if (audited !== undefined && audited !== outcome) {
      conflictingObservations++;
      firstConflict ??= {probe,priorOutcome:outcome,auditedOutcome:audited};
    }
  }
  const base = {schemaVersion:1,candidate,catalogSha256:meta.catalogSha256,referencesSha256:sha(references),
    existingCandidates:candidates.length,probes:probes.length,observed:known.size,observedCost,missingProbeIds,
    conflictingObservations,firstConflict};
  function result(status: RepairStatus, options: {matchingCandidates?: string[];limit?: "candidates" | "bytes";
      catalog?: Buffer;expandedCatalogBytes?: number} = {}) {
    const expandedCatalog = options.catalog ?? null;
    const report = {...base,status,matchingCandidates:options.matchingCandidates ?? [],limit:options.limit ?? null,
      expandedCatalogBytes:options.expandedCatalogBytes ?? expandedCatalog?.length ?? null,
      expandedCatalogSha256:expandedCatalog ? sha(expandedCatalog) : null};
    return {report,expandedCatalog};
  }
  if (conflictingObservations) return result("inconsistent");
  if (missingProbeIds.length) return result("incomplete");
  const outcomes = probes.map(p => known.get(p.id)!);
  const matches = candidates.filter((_,i) => probes.every((p,j) => p.outcomes[i] === outcomes[j]));
  if (matches.length) return result("already-covered",{matchingCandidates:matches});
  if (candidates.length >= 128) return result("catalog-limit",{limit:"candidates"});

  const extended = {schemaVersion:1,...(meta.family === null ? {} : {family:meta.family}),candidates:[...candidates,candidate],
    probes:probes.map((p,i) => ({id:p.id,cost:p.cost,outcomes:[...p.outcomes,outcomes[i]]}))};
  const encoded = Buffer.from(JSON.stringify(extended)+"\n");
  if (encoded.length > limits.catalog) return result("catalog-limit",{limit:"bytes",expandedCatalogBytes:encoded.length});
  return result("extended",{catalog:encoded});
}
