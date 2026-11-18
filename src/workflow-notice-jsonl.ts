import { validateImprovementArtifact } from "./improvement-domains.ts";
import { digestImprovement } from "./improvement-store.ts";
import { decodeNoticeJson } from "./workflow-notice-json.ts";

type JsonObject = Record<string, unknown>;
type Mapping = {
  idField: string; whenFields: Record<string, string>; actionField: string;
  actions: JsonObject; supersedesField?: string;
};

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function name(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

function readMapping(value: unknown, fields: string[]): Mapping {
  const required = ["schemaVersion", "format", "idField", "whenFields", "actionField", "actions"];
  if (!object(value) || !required.every((key) => Object.hasOwn(value, key))
      || Object.keys(value).some((key) => !required.includes(key) && key !== "supersedesField")
      || value.schemaVersion !== 1 || value.format !== "jsonl" || !name(value.idField) || !name(value.actionField)
      || (Object.hasOwn(value, "supersedesField") && !name(value.supersedesField))
      || !object(value.actions) || !Object.keys(value.actions).length || !object(value.whenFields)) {
    throw new Error("Invalid JSONL notice mapping.");
  }
  const whenFields = value.whenFields;
  if (Object.keys(whenFields).length !== fields.length || !fields.length
      || !fields.every((key) => Object.hasOwn(whenFields, key) && name(whenFields[key]))) {
    throw new Error("JSONL mapping must cover the manifest's exact match fields.");
  }
  for (const [key, action] of Object.entries(value.actions)) {
    if (!name(key)) throw new Error("Invalid JSONL action name.");
    validateImprovementArtifact("workflow", {
      defaultQueue: "unused", rules: [{ when: { topic: "unused" }, then: action }],
    });
  }
  return value as Mapping;
}

function field(row: JsonObject, key: string): unknown {
  if (!Object.hasOwn(row, key)) throw new Error(`Missing JSONL notice field: ${key}.`);
  return row[key];
}

export function projectNoticeRows(evidence: Buffer, mapping: unknown, matchFields: string[]): unknown[] {
  const spec = readMapping(mapping, matchFields);
  const rows: unknown[] = [];
  for (let start = 0; start < evidence.length;) {
    const lf = evidence.indexOf(10, start);
    let end = lf < 0 ? evidence.length : lf;
    if (lf >= 0 && end > start && evidence[end - 1] === 13) end--;
    const line = evidence.subarray(start, end);
    const offset = start;
    start = lf < 0 ? evidence.length : lf + 1;
    if (line.length > 16384) throw new Error("JSONL notice line exceeds 16384 bytes.");
    if (line.every((byte) => byte === 32 || byte === 9)) continue;
    if (rows.length === 256) throw new Error("Too many JSONL notice records.");
    const row = decodeNoticeJson(line);
    if (!object(row)) throw new Error("Expected a JSONL notice record.");
    const key = field(row, spec.actionField);
    if (typeof key !== "string" || !Object.hasOwn(spec.actions, key)) throw new Error("Unknown JSONL notice action.");
    const when = Object.fromEntries(matchFields.map((target) => [target, field(row, spec.whenFields[target])]));
    rows.push({ id: field(row, spec.idField), when, then: spec.actions[key],
      byteOffset: offset, sizeBytes: line.length, quoteSha256: digestImprovement(line),
      ...(spec.supersedesField && Object.hasOwn(row, spec.supersedesField) && { supersedes: row[spec.supersedesField] }) });
  }
  if (!rows.length) throw new Error("A JSONL notice source needs at least one record.");
  return rows;
}
