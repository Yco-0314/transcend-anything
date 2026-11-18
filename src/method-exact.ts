import { fields, type Fields } from "./method-input.ts";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

// Canonicalize one value at a time. Arrays keep their order and numbers use JSON's
// serialization of the parsed binary64 value, so nested -0 and 0 compare equal.
function outputKey(value: unknown): string {
  const tokens: string[] = [];
  let nodes = 0;
  function write(item: unknown, depth: number) {
    if (++nodes > 65_536 || depth > 64) throw new Error("Exact output exceeds the size or depth limit.");
    if (Array.isArray(item)) {
      tokens.push("[");
      for (let index = 0; index < item.length; index++) {
        if (index) tokens.push(",");
        write(item[index], depth + 1);
      }
      tokens.push("]");
    } else if (item !== null && typeof item === "object") {
      tokens.push("{");
      const keys = Object.keys(item);
      if (keys.length > 65_536 - nodes) throw new Error("Exact output exceeds the size limit.");
      for (const [index, key] of keys.sort().entries()) {
        if (index) tokens.push(",");
        tokens.push(JSON.stringify(key), ":");
        write((item as Fields)[key], depth + 1);
      }
      tokens.push("}");
    } else if (item === null || typeof item === "boolean" || typeof item === "string" || Number.isFinite(item)) {
      tokens.push(JSON.stringify(item));
    } else {
      throw new Error("Exact outputs and references must be finite JSON.");
    }
  }
  write(value, 0);
  return tokens.join("");
}

export function parseMethodReferences(raw: unknown, protocolSha256: string, observationsSha256: string) {
  const packet = fields(raw, ["schemaVersion", "protocolSha256", "observationsSha256", "labels"]);
  if (packet.schemaVersion !== 1 || packet.protocolSha256 !== protocolSha256 || packet.observationsSha256 !== observationsSha256) {
    throw new Error("Reference packet must identify this protocol and observation packet.");
  }
  if (!Array.isArray(packet.labels) || packet.labels.length > 20_000) throw new Error("Invalid reference label count.");
  const labels = new Map<string, unknown>();
  const strata = new Map<string, string>();
  for (const entry of packet.labels) {
    const { id, expected, stratum } = fields(entry, ["id", "expected"], ["stratum"]);
    if (typeof id !== "string" || !identifier.test(id) || labels.has(id)) throw new Error("Invalid or duplicate reference task ID.");
    if (stratum !== undefined) {
      if (typeof stratum !== "string" || !identifier.test(stratum)) throw new Error("Invalid reference stratum.");
      strata.set(id, stratum);
    }
    labels.set(id, expected);
  }
  return { labels, strata };
}

export function scoreMethodOutputs(results: unknown, ids: string[], references: Map<string, unknown>, taskId: string) {
  const arms = fields(results, ids);
  const reference = references.has(taskId) ? outputKey(references.get(taskId)) : undefined;
  const groups = new Map<string, number>();
  const passed: Record<string, boolean | null> = Object.create(null);
  const sameOutputGroup: Record<string, number> = Object.create(null);
  for (const [index, id] of ids.entries()) {
    const result = fields(arms[id], ["status"], ["output"]);
    sameOutputGroup[id] = index;
    if (result.status === "returned" && Object.hasOwn(result, "output")) {
      const key = outputKey(result.output);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, index);
      else sameOutputGroup[id] = group;
      passed[id] = reference === undefined ? null : reference === key;
    } else if ((result.status === "failed" || result.status === "unscored") && !Object.hasOwn(result, "output")) {
      passed[id] = result.status === "failed" ? false : null;
    } else {
      throw new Error("Expected a returned output, a failed run, or an unscored run.");
    }
  }
  return { passed, sameOutputGroup };
}
