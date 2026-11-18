import { parseExactIntegerJson } from "./exact-integer-json.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import type { ProbeCatalog } from "./probe-planner.ts";

export const limits = { catalog: 8 << 20, task: 512 << 10, history: 8 << 20, answer: 16 << 10,
  trail: 4 << 20, report: 4 << 20, receipt: 4096, cases: 8192 };
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function parse(bytes: Buffer, name: string): unknown {
  return parseExactIntegerJson(decoder.decode(bytes), name);
}

export function fields(v: unknown, required: string[], optional: string[] = []) {
  if (!v || typeof v !== "object" || Array.isArray(v) || !required.every(k => Object.hasOwn(v,k))
      || Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) throw new Error("Unexpected or missing probe field.");
  return v as Record<string, unknown>;
}

export function list(v: unknown, lo: number, hi: number, name: string): unknown[] {
  if (!Array.isArray(v) || v.length < lo || v.length > hi) throw new Error("Invalid " + name + " list length.");
  return v;
}

export function integer(v: unknown, lo: number, hi: number, name: string) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lo || v > hi) throw new Error("Invalid " + name + " integer.");
  return v;
}

export function label(v: unknown, name: string, maxBytes = 256) {
  if (typeof v !== "string" || !v.length || !v.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(v)
      || Buffer.byteLength(v) > maxBytes) throw new Error("Invalid probe " + name + ".");
  return v;
}

export function digest(v: unknown) {
  if (typeof v !== "string" || !/^[0-9a-f]{64}$/u.test(v)) throw new Error("Invalid probe SHA-256.");
  return v;
}

export function distinct(values: string[], name: string) {
  if (new Set(values).size !== values.length) throw new Error("Duplicate " + name + ".");
}

export function catalogOf(bytes: Buffer) {
  const o = fields(parse(bytes,"probe catalog"), ["schemaVersion","candidates","probes"],["family"]);
  if (o.schemaVersion !== 1) throw new Error("Unsupported probe catalog.");
  const candidates = list(o.candidates,1,128,"candidates").map(v => label(v,"candidate"));
  distinct(candidates,"candidate");
  const probes = list(o.probes,1,1024,"probes").map(v => {
    const p = fields(v,["id","cost","outcomes"]);
    const outcomes = list(p.outcomes,candidates.length,candidates.length,"outcomes").map(x => label(x,"outcome",4096));
    return {id:label(p.id,"id"), cost:integer(p.cost,1,1_000_000_000,"cost"), outcomes};
  });
  distinct(probes.map(p=>p.id),"probe ID");
  const family = o.family === undefined ? null : label(o.family,"family");
  const catalogSha256 = digestImprovement(bytes);
  const scopeSha256 = digestImprovement(encodeImprovement(family === null ? {catalogSha256}
    : {family, candidates:candidates.toSorted()}));
  const catalog: ProbeCatalog = {candidates,probes};
  return {catalog, family, catalogSha256, scopeSha256};
}

export function taskOf(bytes: Buffer) {
  const o = fields(parse(bytes,"probe task"),["schemaVersion","caseId","strategy","budget"],["initialObservations"]);
  if (o.schemaVersion !== 1 || !(o.strategy === "first" || o.strategy === "balanced" || o.strategy === "learned"
      || o.strategy === "guaranteed" || o.strategy === "checked")) {
    throw new Error("Invalid probe strategy or task version.");
  }
  const initialObservations = (o.initialObservations === undefined ? [] : list(o.initialObservations,0,1024,"initial observations")).map(v=>{
    const r = fields(v,["probe","outcome"]);
    return {probe:label(r.probe,"id"),outcome:label(r.outcome,"outcome",4096)};
  });
  return {caseId:label(o.caseId,"case ID"),strategy:o.strategy,budget:integer(o.budget,0,Number.MAX_SAFE_INTEGER,"budget"),initialObservations} as const;
}

export function historyOf(bytes: Buffer, meta: ReturnType<typeof catalogOf>) {
  const o = fields(parse(bytes,"probe history"),["schemaVersion","scopeSha256","cases"]);
  if (o.schemaVersion !== 1 || o.scopeSha256 !== meta.scopeSha256) throw new Error("Probe history scope differs.");
  const ids = new Set(meta.catalog.candidates);
  const cases = list(o.cases,0,limits.cases,"history cases").map(v=>{
    const h = fields(v,["caseId","candidate","catalogSha256","confirmationSha256"]);
    const candidate = label(h.candidate,"historical candidate");
    const catalogSha256 = digest(h.catalogSha256);
    if (!ids.has(candidate) || (meta.family === null && catalogSha256 !== meta.catalogSha256)) {
      throw new Error("Probe history candidate or catalog is outside scope.");
    }
    return {caseId:label(h.caseId,"historical case ID"),candidate,catalogSha256,confirmationSha256:digest(h.confirmationSha256)};
  });
  distinct(cases.map(c=>c.caseId),"history case ID");
  distinct(cases.map(c=>c.confirmationSha256),"history confirmation");
  return {schemaVersion:1,scopeSha256:meta.scopeSha256,cases};
}

export function emptyHistory(scopeSha256: string) {
  return Buffer.from(encodeImprovement({schemaVersion:1,scopeSha256,cases:[]}));
}

export function confirmedCounts(candidates: string[], history: ReturnType<typeof historyOf>) {
  const counts = new Map<string, number>();
  for (const row of history.cases) counts.set(row.candidate, (counts.get(row.candidate) ?? 0) + 1);
  return candidates.map(id => counts.get(id) ?? 0);
}

export function answerOf(bytes: Buffer) {
  const a = fields(parse(bytes,"probe answer"),["schemaVersion","planSha256","probe","outcome"]);
  if (a.schemaVersion !== 1) throw new Error("Invalid probe answer version.");
  return {planSha256:digest(a.planSha256),probe:label(a.probe,"id"),outcome:label(a.outcome,"outcome",4096)};
}

export function confirmationOf(bytes: Buffer) {
  const c = fields(parse(bytes,"probe confirmation"),["schemaVersion","caseId","candidate","source"]);
  if (c.schemaVersion !== 1) throw new Error("Invalid probe confirmation version.");
  return {caseId:label(c.caseId,"case ID"),candidate:label(c.candidate,"candidate"),source:label(c.source,"confirmation source",2048)};
}
