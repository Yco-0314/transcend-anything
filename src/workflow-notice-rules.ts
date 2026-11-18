import { validateImprovementArtifact } from "./improvement-domains.ts";
import { digestImprovement as sha } from "./improvement-store.ts";
import { decodeNoticeJson } from "./workflow-notice-json.ts";
import { projectNoticeRows } from "./workflow-notice-jsonl.ts";

type Match = Record<string, string | boolean>;
type Action = { queue: string } | { followUp: string };
type Rule = { when: Match; then: Action };
export type Workflow = { defaultQueue: string; rules: Rule[] };
type Source = { id: string; file: string; sha256: string; changesFile: string; changesSha256: string; url: string; availableAt: string };
export type NoticeManifest = { schemaVersion: 1; base: Workflow; matchFields: string[]; sources: Source[] };
type Claim = Rule & { id: string; source: string; availableAt: string; key: string; supersedes: string[];
  byteOffset: number; sizeBytes: number; quoteSha256: string };

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const filename = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const matchFields = ["topic", "requestedQueue", "priority", "hasOrderId"];
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shape(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return object(value) && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

export function checkDigest(value: unknown): asserts value is string {
  if (!matches(value, /^[a-f0-9]{64}$/u)) throw new Error("Expected a lowercase SHA-256 digest.");
}

export function checkInstant(value: unknown): asserts value is string {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u)) throw new Error("Expected a UTC timestamp at second precision.");
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().replace(".000Z", "Z") !== value) throw new Error("Invalid calendar instant.");
}

export function parseNoticeManifest(bytes: Buffer): NoticeManifest {
  const value = decodeNoticeJson(bytes);
  if (!shape(value, ["schemaVersion", "base", "matchFields", "sources"]) || value.schemaVersion !== 1
      || !Array.isArray(value.matchFields) || !value.matchFields.length || !value.matchFields.every((f) => matchFields.includes(f))
      || new Set(value.matchFields).size !== value.matchFields.length || !Array.isArray(value.sources) || value.sources.length > 128) {
    throw new Error("Invalid workflow notice manifest.");
  }
  validateImprovementArtifact("workflow", value.base);
  const ids = new Set<string>();
  for (const s of value.sources) {
    if (!shape(s, ["id", "file", "sha256", "changesFile", "changesSha256", "url", "availableAt"]) || !matches(s.id, idPattern)
        || ids.has(s.id) || !matches(s.file, filename) || !matches(s.changesFile, filename) || typeof s.url !== "string" || s.url.length > 2048) {
      throw new Error("Invalid or duplicate workflow notice source.");
    }
    const url = new URL(s.url);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Expected an HTTPS notice reference.");
    checkDigest(s.sha256);
    checkDigest(s.changesSha256);
    checkInstant(s.availableAt);
    ids.add(s.id);
  }
  return value as unknown as NoticeManifest;
}

function predicateKey(fields: string[], when: Match) {
  return JSON.stringify(fields.map((name) => when[name]));
}

export function readClaims(source: Source, changes: Buffer, evidence: Buffer, fields: string[]): Claim[] {
  const spec = decodeNoticeJson(changes);
  const rows = Array.isArray(spec) ? spec : projectNoticeRows(evidence, spec, fields);
  if (!Array.isArray(rows) || !rows.length || rows.length > 256) throw new Error("A source needs 1 to 256 reviewed assertions.");
  return rows.map((row) => {
    if (!shape(row, ["id", "when", "then", "byteOffset", "sizeBytes", "quoteSha256"], ["supersedes"])
        || !matches(row.id, idPattern) || !shape(row.when, fields) || !object(row.then)) throw new Error("Invalid notice assertion.");
    const { id, byteOffset, sizeBytes, quoteSha256 } = row;
    validateImprovementArtifact("workflow", { defaultQueue: "unused", rules: [{ when: row.when, then: row.then }] });
    const supersedes = Object.hasOwn(row, "supersedes") ? row.supersedes : [];
    if (!Array.isArray(supersedes) || supersedes.length > 128 || !supersedes.every((ref) => matches(ref, idPattern))
        || new Set(supersedes).size !== supersedes.length) throw new Error("Invalid superseded assertion IDs.");
    checkDigest(quoteSha256);
    if (typeof byteOffset !== "number" || !Number.isSafeInteger(byteOffset) || byteOffset < 0 || typeof sizeBytes !== "number"
        || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 16384 || byteOffset > evidence.length - sizeBytes) {
      throw new Error("Invalid notice citation byte range.");
    }
    const quote = evidence.subarray(byteOffset, byteOffset + sizeBytes);
    if (sha(quote) !== quoteSha256 || !text.decode(quote).trim()) throw new Error("Notice citation differs from the source bytes.");
    const when = row.when as Match;
    return { id, when, then: row.then as Action, source: source.id, availableAt: source.availableAt,
      byteOffset, sizeBytes, quoteSha256, supersedes, key: predicateKey(fields, when) };
  });
}

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function resolveNoticeRules(manifest: NoticeManifest, claims: Claim[]) {
  const byName = new Map(claims.map((claim) => [claim.id, claim]));
  if (byName.size !== claims.length) throw new Error("Duplicate active or historical notice assertion ID.");
  const superseded = new Set<string>();
  const groups = new Map<string, Claim[]>();
  for (const claim of claims.toSorted(byId)) {
    for (const id of claim.supersedes) {
      const parent = byName.get(id);
      if (!parent || parent.key !== claim.key || parent.availableAt >= claim.availableAt) {
        throw new Error("Supersession requires an earlier assertion for the same condition: " + id);
      }
      superseded.add(id);
    }
    const group = groups.get(claim.key);
    if (group) group.push(claim);
    else groups.set(claim.key, [claim]);
  }

  const overrides: Rule[] = [];
  const decisions = [...groups.values()].map((group) => {
    const active = group.filter((c) => !superseded.has(c.id));
    const { when, then } = active[0];
    const conflict = active.some((c) => JSON.stringify(c.then) !== JSON.stringify(then));
    if (!conflict) overrides.push({ when, then });
    return { when, status: conflict ? "conflict" : "applied", assertions: active.map((c) => c.id),
      superseded: group.filter((c) => superseded.has(c.id)).map((c) => c.id) };
  });
  const blocked = decisions.some((d) => d.status === "conflict");
  const retained = manifest.base.rules.filter(({ when }) => !shape(when, manifest.matchFields)
    || !groups.has(predicateKey(manifest.matchFields, when)));
  const artifact = { defaultQueue: manifest.base.defaultQueue, rules: [...overrides, ...retained] };
  if (!blocked) validateImprovementArtifact("workflow", artifact);
  return { artifact: blocked ? null : artifact, decisions, replacedBaseRules: blocked ? 0 : manifest.base.rules.length - retained.length };
}
