import { jsonMemberCount } from "./collection-source.ts";
import { readBounded } from "./local-archive.ts";

import { checkTrainingBytes, pendingTrainingLimit, routeFileLimit, routeLabelLimit, routeRowLimit } from "./text-route-capacity.ts";
export { routeFileLimit, routeRowLimit } from "./text-route-capacity.ts";
export type RouteRow = { id: string; text?: string; topic?: string; context?: string; queue?: string | null };
type Role = "training" | "tickets" | "labels";

export function routeLabel(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && !!value.trim() && Buffer.byteLength(value) <= routeLabelLimit;
}

export async function readRouteRows(path: string, role: Role, allowContext = false, allowEmptyLabels = false) {
  return parseRouteRows(await readBounded(path, routeFileLimit), role, allowContext, allowEmptyLabels);
}

export async function readRouteTrainingArchive(path: string, allowContext: boolean, retainsPending: boolean) {
  const raw = await readBounded(path, retainsPending ? pendingTrainingLimit : routeFileLimit);
  const training = parseRouteRows(raw, "training", allowContext, false);
  checkTrainingBytes(raw, training.rows, retainsPending);
  return training;
}

function parseRouteRows(raw: Buffer, role: Role, allowContext: boolean, allowEmptyLabels: boolean) {
  if (!raw.length && role === "labels" && allowEmptyLabels) return { raw, rows: [] as RouteRow[] };
  const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  const lines = decoded.replace(/\n$/u, "").split("\n", routeRowLimit + 1);
  if (lines.length > routeRowLimit) throw new Error("Too many text routing records.");
  const ids = new Set<string>();
  const rows = lines.map((line, index): RouteRow => {
    const row = JSON.parse(line);
    const invalid = () => new Error(`Invalid or duplicate ${role} record on line ${index + 1}.`);
    if (!row || typeof row !== "object" || Array.isArray(row) || !routeLabel(row.id) || ids.has(row.id)) throw invalid();
    const fields = Object.keys(row);
    const allowed = role === "training" ? ["id", "text", "topic", "queue"] : role === "tickets" ? ["id", "text", "topic"] : ["id", "queue"];
    if (role !== "labels" && allowContext) allowed.push("context");
    if (fields.some((field) => !allowed.includes(field)) || jsonMemberCount(line) !== fields.length) throw invalid();
    if (role !== "labels" && (typeof row.text !== "string" || !row.text.isWellFormed() || !row.text.trim()
        || Buffer.byteLength(row.text) > 4096 || (Object.hasOwn(row, "topic") && !routeLabel(row.topic))
        || (Object.hasOwn(row, "context") && !routeLabel(row.context)))) throw invalid();
    if (role !== "tickets" && !(Object.hasOwn(row, "queue") && (row.queue === null || routeLabel(row.queue)))) throw invalid();
    ids.add(row.id);
    return row;
  });
  return { raw, rows };
}
