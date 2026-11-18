type Mapping = { record: string; detail: string };
type Identifier = string | number;
type Row = Record<string, unknown>;
export type RecordLinkagePolicy = {
  schemaVersion: 1;
  detailId: string;
  keys: readonly Mapping[];
  enabledKeys: readonly string[];
  fields: readonly Mapping[];
};
type LinkageResult = {
  decision: "enrich" | "unchanged" | "review";
  matched: Identifier | null;
  record: Row;
  provenance: Record<string, { detailId: Identifier; field: string }>;
};

function row(value: unknown): value is Row {
  if (value === null || typeof value !== "object") return false;
  const parent = Object.getPrototypeOf(value);
  return parent === Object.prototype || parent === null;
}

function shape(value: unknown, names: string[]): value is Row {
  return row(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function fieldName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value) && !["__proto__", "constructor", "prototype"].includes(value);
}

function mappings(value: unknown, limit: number): Mapping[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > limit) throw new Error("Invalid record-linkage mapping count.");
  const targets = new Set<string>(), sources = new Set<string>();
  return value.map(item => {
    if (!shape(item, ["record", "detail"]) || !fieldName(item.record) || !fieldName(item.detail)
        || targets.has(item.record) || sources.has(item.detail)) throw new Error("Invalid or duplicate record-linkage field mapping.");
    targets.add(item.record);
    sources.add(item.detail);
    return { record: item.record, detail: item.detail };
  });
}

/** Called after the domain has validated and snapshotted the bounded JSON artifact. */
export function parseRecordLinkagePolicy(value: unknown): RecordLinkagePolicy {
  if (!shape(value, ["schemaVersion", "detailId", "keys", "enabledKeys", "fields"])
      || value.schemaVersion !== 1 || !fieldName(value.detailId)) throw new Error("Invalid record-linkage policy.");
  const { detailId } = value;
  const keys = mappings(value.keys, 16);
  const fields = mappings(value.fields, 64);
  const recordKeys = new Set(keys.map(k => k.record)), detailKeys = new Set(keys.map(k => k.detail));
  if (fields.some(f => recordKeys.has(f.record) || detailKeys.has(f.detail) || f.record === detailId || f.detail === detailId)) {
    throw new Error("Record-linkage identity fields cannot be fill fields.");
  }
  if (!Array.isArray(value.enabledKeys) || value.enabledKeys.length > keys.length
      || !value.enabledKeys.every((key): key is string => typeof key === "string" && recordKeys.has(key))
      || new Set(value.enabledKeys).size !== value.enabledKeys.length) throw new Error("Invalid enabled record-linkage keys.");
  return { schemaVersion: 1, detailId, keys, enabledKeys: [...value.enabledKeys], fields };
}

function own(record: Row, name: string) {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function missing(value: unknown) {
  return value === undefined || value === null || value === "";
}

export function isRecordLinkageIdentifier(value: unknown): value is Identifier {
  return typeof value === "string" ? value.length <= 256 && value.trim().length > 0 : Number.isSafeInteger(value);
}

/** Every supplied key must identify the same row, including keys that cannot initiate a match. */
function findMatch(policy: RecordLinkagePolicy, record: Row, details: Row[]) {
  const identities = new Set<Identifier>();
  for (const item of details) {
    const id = own(item, policy.detailId);
    if (!isRecordLinkageIdentifier(id) || identities.has(id)) return;
    identities.add(id);
  }
  let matched: Row | undefined;
  let enabled = false;
  for (const mapping of policy.keys) {
    const key = own(record, mapping.record);
    if (missing(key)) continue;
    if (!isRecordLinkageIdentifier(key)) return;
    const matches = details.filter(item => own(item, mapping.detail) === key);
    if (matches.length !== 1 || (matched && matched !== matches[0])) return;
    matched = matches[0];
    if (policy.enabledKeys.includes(mapping.record)) enabled = true;
  }
  return enabled ? matched : undefined;
}

export function parseRecordLinkageInput(input: unknown): { record: Row; details: Row[] } {
  if (!shape(input, ["record", "details"]) || !row(input.record) || !Array.isArray(input.details)
      || input.details.length > 256 || !input.details.every(row)) {
    throw new Error("Record-linkage input requires one record and up to 256 detail records.");
  }
  return { record: input.record, details: input.details };
}

export function previewRecordLinkage(policy: RecordLinkagePolicy, input: unknown): LinkageResult {
  const { record, details } = parseRecordLinkageInput(input);
  const targets = policy.fields.filter(f => missing(own(record, f.record)));
  if (!targets.length) return { decision: "unchanged", matched: null, record, provenance: {} };
  const match = findMatch(policy, record, details);
  if (!match || targets.some(f => missing(own(match, f.detail)))) return { decision: "review", matched: null, record, provenance: {} };

  const detailId = match[policy.detailId] as Identifier;
  const output = { ...record };
  const provenance: LinkageResult["provenance"] = {};
  for (const field of targets) {
    output[field.record] = match[field.detail];
    provenance[field.record] = { detailId, field: field.detail };
  }
  return { decision: "enrich", matched: detailId, record: output, provenance };
}
