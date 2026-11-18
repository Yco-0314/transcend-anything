import { createHash } from "node:crypto";

import { readBounded } from "./local-archive.ts";
import { readImprovementLedger, runImprovement } from "./improvement.ts";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const fieldName = /^(?!constructor$|prototype$)[a-zA-Z][a-zA-Z0-9_]{0,47}$/u;
const label = /^[a-z][a-z0-9_-]{0,31}$/u;
const sha256 = /^[a-f0-9]{64}$/iu;

function sourceFields(value: unknown, minimum: number): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > 16 || new Set(value).size !== value.length
      || value.some((field) => typeof field !== "string" || !fieldName.test(field))) {
    throw new Error("Invalid screened input sources.");
  }
  return value;
}

function digestAgreement(raw: Record<string, unknown>, sources: string[]) {
  const present = sources.filter((field) => Object.hasOwn(raw, field)).map((field) => raw[field]);
  const valid = present.filter((digest): digest is string => typeof digest === "string" && sha256.test(digest));
  if (new Set(valid.map((digest) => digest.toLowerCase())).size > 1) return "conflict";
  if (valid.length !== present.length) return "invalid";
  return present.length === sources.length ? "agree" : "missing";
}

function screenMarker(output: Record<string, unknown>, name: string, condition: boolean, marker: unknown) {
  if (marker === undefined) output[name] = condition;
  else if (typeof marker !== "string" || !label.test(marker)) throw new Error("Invalid screened input marker.");
  else if (condition) output[name] = marker;
}

function screen(profile: unknown, raw: unknown) {
  if (!record(profile) || profile.version !== 1 || !record(profile.fields) || !record(raw)) {
    throw new Error("Screened input requires a versioned profile and a JSON object.");
  }
  const fields = Object.entries(profile.fields);
  if (!fields.length || fields.length > 32) throw new Error("Invalid screened input profile.");
  const output = Object.create(null);
  for (const [name, rule] of fields) {
    if (!fieldName.test(name) || !record(rule)) throw new Error("Invalid screened input profile.");
    if (rule.kind === "presence") {
      if (typeof rule.source !== "string" || !fieldName.test(rule.source)) throw new Error("Invalid screened input profile.");
      screenMarker(output, name, Object.hasOwn(raw, rule.source), rule.marker);
    } else if (rule.kind === "sha256-agreement") {
      output[name] = digestAgreement(raw, sourceFields(rule.sources, 2));
    } else if (rule.kind === "all-true") {
      const confirmed = sourceFields(rule.sources, 1).every((field) => Object.hasOwn(raw, field) && raw[field] === true);
      screenMarker(output, name, confirmed, rule.marker);
    } else if (rule.kind === "enum") {
      if (!Array.isArray(rule.values) || rule.values.length < 1 || rule.values.length > 32
          || rule.values.some((entry) => typeof entry !== "string" || !label.test(entry))) {
        throw new Error("Invalid screened input profile.");
      }
      if (Object.hasOwn(raw, name)) {
        if (!rule.values.includes(raw[name])) throw new Error("Screened input contains an unapproved category.");
        output[name] = raw[name];
      }
    } else {
      throw new Error("Invalid screened input profile.");
    }
  }
  return JSON.parse(JSON.stringify(output));
}

export async function runScreenedImprovement(workspace: string, objectId: string, profile: unknown, path: string,
  requestId?: string,
) {
  const { state } = await readImprovementLedger(workspace, objectId);
  if (state.domain === "record-linkage") throw new Error("Record-linkage requires record and details inputs. Use improvement-run.");
  if (state.domain === "coding") throw new Error("Screened inputs require a declarative improvement object.");
  let raw;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(path, 256 * 1024)));
  } catch {
    throw new Error("Screened input requires readable, bounded UTF-8 JSON.");
  }
  if (requestId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,127}$/u.test(requestId)) {
    throw new Error("Invalid screened request ID.");
  }
  const key = requestId === undefined ? undefined
    : "screened:" + createHash("sha256").update(requestId).digest("hex");
  return runImprovement(workspace, objectId, screen(profile, raw), undefined, undefined, key);
}
