import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import { parseRecordLinkagePolicy, previewRecordLinkage, type RecordLinkagePolicy } from "./record-linkage.ts";

const domainContracts = {
  coding: { schemaVersion: 1, permissions: ["trusted-local-code"] },
  workflow: { schemaVersion: 1, permissions: [] },
  "data-quality": { schemaVersion: 1, permissions: [] },
  "record-linkage": { schemaVersion: 1, permissions: [] },
} as const;

export type ImprovementDomain = keyof typeof domainContracts;

export function isImprovementDomain(value: unknown): value is ImprovementDomain {
  return typeof value === "string" && Object.hasOwn(domainContracts, value);
}

export function improvementDomainContract(domain: ImprovementDomain) {
  const { schemaVersion, permissions } = domainContracts[domain];
  return { schemaVersion, permissions: [...permissions] };
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type ExecutionOptions = { signal?: AbortSignal };
type EvaluationCheck = { id: string; passed: boolean; protected: boolean };
type JsonScalar = null | boolean | number | string;
type QualityFieldType = "array" | "boolean" | "null" | "number" | "object" | "string";
export type DataQualityCheckV1 = { id: string; field: string } & (
  { kind: "required" } | { kind: "type"; type: QualityFieldType }
  | { kind: "range"; min: number; max?: number } | { kind: "range"; min?: number; max: number }
  | { kind: "enum"; values: readonly JsonScalar[] });
export type DataQualityArtifactV1 = { schemaVersion: 1; checks: readonly DataQualityCheckV1[] };
export type ImprovementEvaluationCacheIdentity = { evaluator: string; sourceSha256?: string; key?: string };
type RoutingMatch = Partial<{ priority: string; requestedQueue: string; topic: string; hasOrderId: boolean }>;
type RoutingAction = { queue: string } | { followUp: string };
type QualityCheck = { id: string; field: string; passes: (value: JsonValue | undefined) => boolean };

type Artifact =
  | { domain: "coding"; source: string; entrypoint: string }
  | { domain: "workflow"; defaultQueue: string; rules: { when: RoutingMatch; then: RoutingAction }[] }
  | { domain: "data-quality"; checks: QualityCheck[] }
  | { domain: "record-linkage"; policy: RecordLinkagePolicy };

interface ImprovementCase {
  id: string;
  input: JsonValue;
  expected: JsonValue;
  protected: boolean;
}

const maxJsonBytes = 256 * 1024;
export const maxSourceBytes = 256 * 1024;
const maxRules = 128;
const maxCases = 128;
const maxCachedSuites = 32;
const cachedSuites = new Map<string, EvaluationCheck[]>();
const suiteTimeoutMs = 30_000;
const invocationTimeoutMs = 3_000;
const ticketFields = ["priority", "requestedQueue", "topic", "orderId"] as const;
const matchFields = ["priority", "requestedQueue", "topic", "hasOrderId"] as const;

// The subprocess uses the same JSON value checks for entrypoint outputs.
function assertJsonValue(value: unknown, label: string): asserts value is JsonValue {
  const ancestors = new Set<object>();
  const fail = () => { throw new Error(`${label} must be a JSON value with at most 64 levels of nesting.`); };
  function visit(item: unknown, depth: number) {
    if (depth > 64) return fail();
    if (item === null || typeof item === "string" || typeof item === "boolean" || Number.isFinite(item)) return;
    if (typeof item !== "object" || ancestors.has(item)) return fail();
    const prototype = Object.getPrototypeOf(item);
    const array = Array.isArray(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return fail();
    const keys = Object.keys(item);
    if (Reflect.ownKeys(item).length !== keys.length + (array ? 1 : 0)) return fail();
    if (array && (keys.length !== item.length || keys.some((key, index) => key !== String(index)))) return fail();
    ancestors.add(item);
    for (const key of keys) {
      const property = Object.getOwnPropertyDescriptor(item, key);
      if (!property || !Object.hasOwn(property, "value")) return fail();
      visit(property.value, depth + 1);
    }
    ancestors.delete(item);
  }
  visit(value, 0);
}

function boundedJson(value: unknown, label: string): JsonValue {
  assertJsonValue(value, label);
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized) > maxJsonBytes) throw new Error(`${label} exceeds the JSON byte limit.`);
  return JSON.parse(serialized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Reflect.ownKeys(record).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return typeof key === "string" && keys.includes(key) && descriptor?.enumerable && Object.hasOwn(descriptor, "value");
  });
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

function qualityType(value: JsonValue | undefined) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function parseQualityArtifact(artifact: unknown): Extract<Artifact, { domain: "data-quality" }> {
  const policy = boundedJson(artifact, "Data quality artifact");
  if (!isRecord(policy) || !hasOnlyKeys(policy, ["schemaVersion", "checks"]) || policy.schemaVersion !== 1
      || !Array.isArray(policy.checks) || policy.checks.length === 0 || policy.checks.length > maxRules) {
    throw new Error("Invalid data quality artifact. Supply schemaVersion 1 and 1 to 128 checks.");
  }
  const ids = new Set<string>();
  const checks = policy.checks.map((check, index): QualityCheck => {
    const invalid = () => new Error(`Invalid data quality check ${index + 1}. Use a unique id and a supported check for one field.`);
    if (!isRecord(check) || !isLabel(check.id) || !isLabel(check.field) || ids.has(check.id)) throw invalid();
    const { id, field, kind, type, min, max, values } = check;
    const keys = ["id", "field", "kind"];
    ids.add(id);
    if (kind === "required" && hasOnlyKeys(check, keys)) {
      return { id, field, passes: (value) => value !== undefined && value !== null };
    }
    if (kind === "type" && hasOnlyKeys(check, [...keys, "type"]) && typeof type === "string"
        && ["array", "boolean", "null", "number", "object", "string"].includes(type)) {
      return { id, field, passes: (value) => qualityType(value) === type };
    }
    if (kind === "range" && hasOnlyKeys(check, [...keys, "min", "max"]) && (min !== undefined || max !== undefined)
        && (min === undefined || typeof min === "number") && (max === undefined || typeof max === "number")
        && (min === undefined || max === undefined || min <= max)) {
      const lower = typeof min === "number" ? min : -Infinity;
      const upper = typeof max === "number" ? max : Infinity;
      return { id, field, passes: (value) => typeof value === "number" && value >= lower && value <= upper };
    }
    if (kind === "enum" && hasOnlyKeys(check, [...keys, "values"]) && Array.isArray(values)
        && values.length > 0 && values.length <= maxRules && values.every((value) => value === null || typeof value !== "object")) {
      const allowed = new Set<JsonValue | undefined>(values);
      return { id, field, passes: (value) => allowed.has(value) };
    }
    throw invalid();
  });
  return { domain: "data-quality", checks };
}

function parseArtifact(domain: ImprovementDomain, artifact: unknown): Artifact {
  if (domain === "data-quality") return parseQualityArtifact(artifact);
  if (domain === "record-linkage") return { domain, policy: parseRecordLinkagePolicy(boundedJson(artifact, "Record-linkage policy")) };
  if (domain === "coding") {
    if (!isRecord(artifact) || !hasOnlyKeys(artifact, ["source", "entrypoint"]) || !Object.hasOwn(artifact, "source")
      || typeof artifact.source !== "string" || !artifact.source.trim() || Buffer.byteLength(artifact.source) > maxSourceBytes) {
      throw new Error("Invalid coding improvement artifact. Supply nonempty standalone ES module source up to 256 KiB.");
    }
    if (!Object.hasOwn(artifact, "entrypoint") || !isLabel(artifact.entrypoint)) {
      throw new Error("The coding artifact entrypoint must be a nonempty JavaScript export name.");
    }
    return { domain, source: artifact.source, entrypoint: artifact.entrypoint };
  }
  if (domain !== "workflow") throw new Error(`Unknown improvement domain ${domain}.`);

  // Validate and copy the owner's rules so evaluation always uses the same snapshot.
  const workflow = boundedJson(artifact, "Workflow artifact");
  if (!isRecord(workflow) || !hasOnlyKeys(workflow, ["defaultQueue", "rules"])
    || !isLabel(workflow.defaultQueue) || !Array.isArray(workflow.rules) || workflow.rules.length > maxRules) {
    throw new Error("Invalid workflow improvement artifact. Supply a defaultQueue and up to 128 rules.");
  }
  const rules = workflow.rules.map((rule, index) => {
    if (!isRecord(rule) || !hasOnlyKeys(rule, ["when", "then"]) || !isRecord(rule.when)
      || !isRecord(rule.then) || !hasOnlyKeys(rule.when, matchFields) || Object.keys(rule.when).length === 0) {
      throw new Error(`Invalid workflow rule ${index + 1}. Supply when conditions and a then action.`);
    }
    for (const [field, value] of Object.entries(rule.when)) {
      if (field === "hasOrderId" ? typeof value !== "boolean" : !isLabel(value)) {
        throw new Error(`Invalid ${field} condition in workflow rule ${index + 1}.`);
      }
    }
    const when: RoutingMatch = rule.when;
    if (hasOnlyKeys(rule.then, ["queue"]) && isLabel(rule.then.queue)) return { when, then: { queue: rule.then.queue } };
    if (hasOnlyKeys(rule.then, ["followUp"]) && isLabel(rule.then.followUp)) return { when, then: { followUp: rule.then.followUp } };
    throw new Error(`Invalid workflow rule ${index + 1}. Supply one queue or followUp action.`);
  });
  return { domain, defaultQueue: workflow.defaultQueue, rules };
}

function parseCases(cases: unknown): ImprovementCase[] {
  if (!Array.isArray(cases) || cases.length === 0 || cases.length > maxCases) {
    throw new Error("Improvement evaluation needs 1 to 128 cases.");
  }
  const ids = new Set<string>();
  const parsed: ImprovementCase[] = [];
  for (const entry of cases) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ["id", "input", "expected", "protected"])
      || !isLabel(entry.id) || !Object.hasOwn(entry, "input") || !Object.hasOwn(entry, "expected")) {
      throw new Error("Each improvement case needs an id, input and expected output.");
    }
    if (ids.has(entry.id)) throw new Error(`Duplicate improvement case ID ${entry.id}.`);
    ids.add(entry.id);
    if (Object.hasOwn(entry, "protected") && typeof entry.protected !== "boolean") {
      throw new Error(`The protected field of improvement case ${entry.id} must be boolean.`);
    }
    parsed.push({
      id: entry.id,
      input: boundedJson(entry.input, `Case ${entry.id} input`),
      expected: boundedJson(entry.expected, `Case ${entry.id} expected output`),
      protected: entry.protected === true,
    });
  }
  return parsed;
}

export function validateImprovementArtifact(domain: ImprovementDomain, artifact: unknown): void {
  parseArtifact(domain, artifact);
}

export function validateImprovementCases(cases: unknown): void {
  parseCases(cases);
}

const run = promisify(execFile);
const worker = `
import { readFileSync } from "node:fs";
const assertJsonValue = (${assertJsonValue.toString()});
try {
  for (const name of Object.keys(process.env)) delete process.env[name];
  const { source, entrypoint, input } = JSON.parse(readFileSync(0, "utf8"));
  const url = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
  const exports = await import(url);
  const execute = exports[entrypoint];
  if (typeof execute !== "function") throw new Error("Entrypoint is absent or is not callable.");
  const output = await execute(input);
  assertJsonValue(output, "Coding output");
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  process.stderr.write(String(error).slice(0, 1024));
  process.exitCode = 1;
}
`;

async function runCoding(artifact: Extract<Artifact, { domain: "coding" }>, input: JsonValue, signal?: AbortSignal) {
  const execution = run(process.execPath, ["--permission", "--max-old-space-size=64", "--input-type=module", "-e", worker], {
    env: {}, encoding: "utf8", timeout: invocationTimeoutMs, killSignal: "SIGKILL", maxBuffer: maxJsonBytes, signal,
  });
  execution.child.stdin?.on("error", () => {});
  execution.child.stdin?.end(JSON.stringify({ source: artifact.source, entrypoint: artifact.entrypoint, input }));
  let stdout: string;
  try {
    ({ stdout } = await execution);
  } catch (cause) {
    signal?.throwIfAborted();
    const failure = cause as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: string };
    if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("Coding artifact exceeded the output byte limit.");
    if (failure.killed && failure.signal === "SIGKILL") throw new DOMException("Coding artifact timed out.", "TimeoutError");
    const diagnostic = failure.stderr?.trim().slice(0, 1024);
    throw new Error(diagnostic ? `Coding artifact execution failed. ${diagnostic}` : "Coding artifact execution failed.");
  }
  try {
    const output: unknown = JSON.parse(stdout);
    assertJsonValue(output, "Coding output");
    return output;
  } catch {
    throw new Error("Coding artifact must emit one JSON output.");
  }
}

export function workflowRoutingFeatures(input: unknown): RoutingMatch {
  if (!isRecord(input)) throw new Error("Workflow input must be a JSON ticket object.");
  for (const field of ticketFields) {
    if (Object.hasOwn(input, field) && !isLabel(input[field])) {
      throw new Error(`Workflow ticket ${field} must be a nonempty string.`);
    }
  }
  return {
    priority: input.priority as string | undefined,
    requestedQueue: input.requestedQueue as string | undefined,
    topic: input.topic as string | undefined,
    hasOrderId: Object.hasOwn(input, "orderId"),
  };
}

function previewWorkflow(artifact: Extract<Artifact, { domain: "workflow" }>, input: JsonValue): RoutingAction {
  const ticket = workflowRoutingFeatures(input);
  const match = artifact.rules.find(({ when }) => Object.entries(when).every(([field, value]) => (
    ticket[field as keyof RoutingMatch] === value
  )));
  return match ? { ...match.then } : { queue: artifact.defaultQueue };
}

async function execute(artifact: Artifact, input: JsonValue, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (artifact.domain === "coding") return runCoding(artifact, input, signal);
  if (artifact.domain === "workflow") return previewWorkflow(artifact, input);
  if (artifact.domain === "record-linkage") {
    const output = previewRecordLinkage(artifact.policy, input);
    if (Buffer.byteLength(JSON.stringify(output)) > maxJsonBytes) throw new Error("Record-linkage output exceeds the JSON byte limit.");
    return output;
  }
  if (!isRecord(input)) throw new Error("Data quality input must be a JSON record.");
  const failures = artifact.checks.filter(({ field, passes }) => !passes(Object.hasOwn(input, field)
    ? input[field] as JsonValue : undefined)).map(({ id }) => id);
  return { valid: failures.length === 0, failures };
}

/** Evaluate a declarative policy or invoke a trusted local ES module supplied by the maintainer. */
export async function executeImprovement(
  domain: ImprovementDomain, artifact: unknown, input: unknown, { signal }: ExecutionOptions = {},
): Promise<unknown> {
  return execute(parseArtifact(domain, artifact), boundedJson(input, "Improvement input"), signal);
}

async function evaluateSuite(snapshot: Artifact, suite: ImprovementCase[], signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(suiteTimeoutMs);
  const executionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const checks: EvaluationCheck[] = [];
  for (const entry of suite) {
    const output = await execute(snapshot, entry.input, executionSignal);
    checks.push({ id: entry.id, passed: isDeepStrictEqual(output, entry.expected), protected: entry.protected });
  }
  return { checks };
}

export async function evaluateImprovement(
  domain: ImprovementDomain, artifact: unknown, cases: unknown, { signal }: ExecutionOptions = {},
): Promise<{ checks: EvaluationCheck[] }> {
  return evaluateSuite(parseArtifact(domain, artifact), parseCases(cases), signal);
}

/** Cache verified checks for declarative policies when the caller can bind an evaluation to its provenance. */
export async function evaluateCachedImprovement(
  domain: ImprovementDomain, artifact: unknown, cases: unknown, identity: ImprovementEvaluationCacheIdentity,
  options: ExecutionOptions = {},
): Promise<{ checks: EvaluationCheck[]; cache: "hit" | "miss" | "bypass" }> {
  if (domain === "coding") return { ...await evaluateImprovement(domain, artifact, cases, options), cache: "bypass" };
  const { evaluator, sourceSha256, key } = identity;
  if (!isLabel(evaluator) || (sourceSha256 !== undefined
      && (typeof sourceSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sourceSha256)))
      || (key !== undefined && !isLabel(key))) throw new Error("Invalid improvement evaluation cache identity.");
  options.signal?.throwIfAborted();
  const snapshot = parseArtifact(domain, artifact);
  const suite = parseCases(cases);
  const digest = createHash("sha256")
    .update(JSON.stringify([domain, domainContracts[domain].schemaVersion, evaluator, sourceSha256, key, artifact]));
  for (const entry of suite) digest.update("\0").update(JSON.stringify(entry));
  const cacheKey = digest.digest("hex");
  const previous = cachedSuites.get(cacheKey);
  if (previous) {
    cachedSuites.delete(cacheKey);
    cachedSuites.set(cacheKey, previous);
    return { checks: previous.map((check) => ({ ...check })), cache: "hit" };
  }
  const { checks } = await evaluateSuite(snapshot, suite, options.signal);
  cachedSuites.delete(cacheKey);
  cachedSuites.set(cacheKey, checks.map((check) => ({ ...check })));
  if (cachedSuites.size > maxCachedSuites) cachedSuites.delete(cachedSuites.keys().next().value!);
  return { checks, cache: "miss" };
}
