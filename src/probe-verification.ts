import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { catalogOf, digest, distinct, fields, integer, label, limits, list, parse } from "./probe-input.ts";
import type { PolicyRevision } from "./probe-policy.ts";

export function verifyProbePanel(planSha256: string, meta: ReturnType<typeof catalogOf>, caseId: string, candidates: string[],
    checks: Buffer, references: Buffer, revision: PolicyRevision | 3, policyCheckSha256?: string) {
  if (candidates.length !== 1) throw new Error("Probe audit requires an individually identified candidate.");
  const candidate = candidates[0], index = meta.catalog.candidates.indexOf(candidate);
  const c = fields(parse(checks,"probe audit predictions"),["schemaVersion","planSha256","checks"]);
  if (c.schemaVersion !== 1 || digest(c.planSha256) !== planSha256) throw new Error("Audit predictions belong to a different plan.");
  const width = meta.catalog.candidates.length;
  const panel = list(c.checks,1,1024,"audit checks").map(v => {
    const p = fields(v,["id","cost","outcomes"]);
    return {id:label(p.id,"check ID"),cost:integer(p.cost,1,1_000_000_000,"check cost"),
      outcomes:list(p.outcomes,width,width,"check outcomes").map(x => label(x,"check outcome",4096))};
  });
  distinct(panel.map(p=>p.id),"audit check");
  const merged = new Map(meta.catalog.probes.map(p=>[p.id,p]));
  for (const probe of panel) {
    const old = merged.get(probe.id);
    if (old && (old.cost !== probe.cost || old.outcomes.some((v,i)=>v !== probe.outcomes[i]))) {
      throw new Error("Audit changes a previously declared probe.");
    }
    merged.set(probe.id,probe);
  }
  if (merged.size > 1024) throw new Error("Extended probe catalog exceeds its row limit.");
  const extended = {schemaVersion:1,...(meta.family === null ? {} : {family:meta.family}),
    candidates:meta.catalog.candidates, probes:[...merged.values()]};
  const catalogBytes = Buffer.from(JSON.stringify(extended)+"\n");
  if (catalogBytes.length > limits.catalog) throw new Error("Extended probe catalog exceeds its byte limit.");

  const r = fields(parse(references,"probe audit references"),["schemaVersion","checksSha256","caseId","source","observations"]);
  if (r.schemaVersion !== 1 || r.caseId !== caseId || digest(r.checksSha256) !== sha(checks)) {
    throw new Error("Independent references do not match the audit panel or case.");
  }
  const source = label(r.source,"audit source",2048);
  const known = new Map<string,string>(), ids = new Set(panel.map(p=>p.id));
  for (const v of list(r.observations,0,panel.length,"audit observations")) {
    const a = fields(v,["probe","outcome"]), id = label(a.probe,"check ID");
    if (!ids.has(id) || known.has(id)) throw new Error("Undeclared or repeated probe audit reference.");
    known.set(id,label(a.outcome,"observed outcome",4096));
  }

  let mismatches = 0, auditCost = 0;
  let firstMismatch: {probe:string;expected:string;actual:string;cost:number} | null = null;
  for (const p of panel) {
    if (!known.has(p.id)) continue;
    const actual = known.get(p.id)!;
    auditCost += p.cost;
    if (p.outcomes[index] !== actual) {
      mismatches++;
      firstMismatch ??= {probe:p.id,expected:p.outcomes[index],actual,cost:p.cost};
    }
  }
  const report = {schemaVersion:1,status:mismatches ? "refuted" : known.size ? "supported" : "unobserved",
    caseId,candidate,planSha256,source,checksSha256:sha(checks),referencesSha256:sha(references),
    extendedCatalogSha256:sha(catalogBytes),declared:panel.length,observed:known.size,unknown:panel.length-known.size,
    complete:known.size === panel.length,auditCost,mismatches,firstMismatch};
  const reportBytes = Buffer.from(encode(report));
  const receipt = Buffer.from(encode({schemaVersion:1,method:`probe-audit@${revision}`,planSha256,
    ...(policyCheckSha256 ? {policyCheckSha256} : {}),checksSha256:report.checksSha256,
    referencesSha256:report.referencesSha256,extendedCatalogSha256:report.extendedCatalogSha256,reportSha256:sha(reportBytes)}));
  return {report,reportBytes,receipt,receiptSha256:sha(receipt),catalogBytes,checks,references};
}
