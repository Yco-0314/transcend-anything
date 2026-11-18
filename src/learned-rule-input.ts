import { parseExactIntegerJson } from "./exact-integer-json.ts";
import { readBounded } from "./local-archive.ts";

export const maxRows = 8192;
export const maxFileBytes = 8 * 1024 * 1024;
export const maxSeen = 32768;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export type Assessment = { passed: boolean | null; cost: number | null };
export type Intake = { id: string; cohortSha256: string; features: Record<string, number | null> };
export type Review = { id: string; baseline: Assessment; alternative: Assessment };
export type History = Intake & Review;
export type Spec = { schemaVersion: 1; baseline: string; alternative: string; features: string[]; costUnit: string;
  minSupport: number; maxRegressions: number };

function parse(raw: string) {
  return parseExactIntegerJson(raw, "learned rule input");
}

export function shape(v: unknown, keys: string[]) {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v,k))) {
    throw new Error("Unexpected or missing learned rule field.");
  }
  return v as Record<string, unknown>;
}
function name(value: unknown) {
  if (typeof value !== "string" || !value.isWellFormed() || !value.trim() || Buffer.byteLength(value) > 256) throw new Error("Invalid learned rule identifier.");
  return value;
}
export function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new Error("Invalid SHA-256.");
  return value;
}
function integer(v: unknown, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new Error("Invalid learned rule integer.");
  return v;
}
export function readSpec(raw: Buffer): Spec {
  const o = shape(parse(utf8.decode(raw)), ["schemaVersion", "baseline", "alternative", "features", "costUnit", "minSupport", "maxRegressions"]);
  if (o.schemaVersion !== 1 || !Array.isArray(o.features) || o.features.length < 1 || o.features.length > 32) throw new Error("Invalid rule version or feature count.");
  const features = o.features.map(name);
  if (new Set(features).size !== features.length || o.baseline === o.alternative) throw new Error("Rule features and method names must be distinct within their lists.");
  return { schemaVersion: 1, baseline: name(o.baseline), alternative: name(o.alternative), features, costUnit: name(o.costUnit),
    minSupport: integer(o.minSupport, 1, maxRows), maxRegressions: integer(o.maxRegressions, 0, maxRows) };
}
function assessment(value: unknown): Assessment {
  const o = shape(value, ["passed", "cost"]);
  if (o.passed !== null && typeof o.passed !== "boolean") throw new Error("Invalid method verdict.");
  return { passed: o.passed as boolean | null, cost: o.cost === null ? null : integer(o.cost, 0) };
}
function intake(o: Record<string, unknown>, spec: Spec): Intake {
  const f = shape(o.features, spec.features);
  const features = Object.fromEntries(spec.features.map(k => [k, f[k] === null ? null : integer(f[k])]));
  return { id: name(o.id), cohortSha256: digest(o.cohortSha256), features };
}
export const asCase = (v: unknown, spec: Spec) => intake(shape(v, ["id", "cohortSha256", "features"]), spec);
export function asHistory(v: unknown, spec: Spec): History {
  const o = shape(v, ["id", "cohortSha256", "features", "baseline", "alternative"]);
  return { ...intake(o, spec), baseline: assessment(o.baseline), alternative: assessment(o.alternative) };
}
export function asReview(v: unknown): Review {
  const o = shape(v, ["id", "baseline", "alternative"]);
  return { id: name(o.id), baseline: assessment(o.baseline), alternative: assessment(o.alternative) };
}
export async function readBatch<T extends { id: string; cohortSha256?: string }>(path: string, check: (v: unknown) => T, allowEmpty = false) {
  const raw = await readBounded(path, maxFileBytes);
  const lines = allowEmpty && !raw.length ? [] : utf8.decode(raw).replace(/\n$/u, "").split("\n", maxRows + 1);
  if (lines.length > maxRows) throw new Error("Too many learned rule rows.");
  const ids = new Set<string>(), cohorts = new Set<string>();
  const rows = lines.map(line => {
    if (Buffer.byteLength(line) > 64 * 1024) throw new Error("Learned rule line exceeds 64 KiB.");
    const row = check(parse(line));
    if (ids.has(row.id) || (row.cohortSha256 && cohorts.has(row.cohortSha256))) throw new Error("Repeated rule ID or cohort.");
    ids.add(row.id);
    if (row.cohortSha256) cohorts.add(row.cohortSha256);
    return row;
  });
  return { raw, rows };
}
