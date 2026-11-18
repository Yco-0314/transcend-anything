import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { workflowRoutingFeatures, type DataQualityArtifactV1, type ImprovementDomain } from "./improvement-domains.ts";
import { isRecordLinkageIdentifier, parseRecordLinkageInput, parseRecordLinkagePolicy } from "./record-linkage.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";

import type { Ledger, Release } from "./improvement.ts";

export type ExecutionIdentity = { evaluator: string; runtime: string };
export type SourceProvenance = { artifactSha256: string; evidenceSha256: string; evidenceId: string; provider: string };
export type CohortInput = {
  id?: string; input: unknown; provenance?: Pick<SourceProvenance, "artifactSha256"> & Partial<Pick<SourceProvenance, "provider">>;
};

export const digestPattern = /^[a-f0-9]{64}$/u;
const evidencePattern = /^ev_[a-f0-9]{64}$/u;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function supportedProvider(value: unknown) {
  return typeof value === "string" && (value === "ta-javascript@1" || value === "ta-artifacts@1"
    || /^rea-agents@[0-9]+\.[0-9]+\.[0-9]+$/u.test(value));
}

export function validSourceProvenance(value: unknown): value is SourceProvenance {
  return object(value) && Object.keys(value).length === 4
    && typeof value.artifactSha256 === "string" && digestPattern.test(value.artifactSha256)
    && typeof value.evidenceSha256 === "string" && digestPattern.test(value.evidenceSha256)
    && typeof value.evidenceId === "string" && evidencePattern.test(value.evidenceId)
    && supportedProvider(value.provider);
}

function canonicalInput(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalInput).join(",") + "]";
  if (object(value)) return "{" + Object.keys(value).sort().map((key) =>
    JSON.stringify(key) + ":" + canonicalInput(value[key])).join(",") + "}";
  return JSON.stringify(value);
}

export function inputIdentity(value: unknown) {
  return digestImprovement(canonicalInput(value));
}

function linkedSources(facts: unknown) {
  if (!object(facts) || !supportedProvider(facts.provider)
      || typeof facts.sourceEvidenceId !== "string" || !evidencePattern.test(facts.sourceEvidenceId)
      || !Array.isArray(facts.links)) return;
  const files = new Set<string>();
  for (const link of facts.links) {
    if (!object(link) || typeof link.file !== "string" || !object(link.evidence)
        || typeof link.evidence.sha256 !== "string" || !digestPattern.test(link.evidence.sha256)) return;
    files.add(canonicalInput([link.file, link.evidence.sha256]));
  }
  return canonicalInput([...files].sort());
}

function observationIdentity(input: unknown): { artifact?: string; sources?: string } {
  if (!object(input)) return {};
  if (input.source === "artifact" && object(input.evidence)
      && typeof input.evidence.artifactSha256 === "string" && digestPattern.test(input.evidence.artifactSha256)) {
    return { artifact: input.evidence.artifactSha256, sources: linkedSources(input.evidence.facts) };
  }
  if (input.source === "rea") {
    const artifact = object(input.capture) && object(input.capture.artifact) ? input.capture.artifact.sha256 : undefined;
    if (typeof artifact === "string" && digestPattern.test(artifact)) return { artifact };
    if (object(input.evidence) && object(input.evidence.subject) && object(input.evidence.subject.digest)
        && typeof input.evidence.subject.digest.sha256 === "string" && digestPattern.test(input.evidence.subject.digest.sha256)) {
      return { artifact: input.evidence.subject.digest.sha256 };
    }
  }
  return { sources: linkedSources(input.facts) };
}

function crossJavaScriptProviders(left: CohortInput["provenance"], right: CohortInput["provenance"]) {
  const a = left?.provider;
  const b = right?.provider;
  return (a === "ta-javascript@1" && b?.startsWith("rea-agents@"))
    || (b === "ta-javascript@1" && a?.startsWith("rea-agents@"));
}

export function capturedArtifactSource(input: unknown) {
  if (!object(input) || input.source !== "artifact" || !object(input.evidence)) return;
  const { artifactSha256, capability, observation } = input.evidence;
  if (typeof artifactSha256 !== "string" || !digestPattern.test(artifactSha256)) return;
  if (capability === "inspect-linux-module" && object(observation) && object(observation.moduleImage)) {
    const sha = observation.moduleImage.sha256;
    return { file: artifactSha256, moduleImage: typeof sha === "string" && digestPattern.test(sha) ? sha : undefined };
  }
  return { file: artifactSha256 };
}

/** All source IDs exposed to the evaluator count, including decoys and keys disabled for matching. */
export function linkageSourceProjection(artifacts: readonly unknown[]) {
  if (!artifacts.length) throw new Error("Record-linkage cohorts require a declared identity policy.");
  const identities = new Set<string>();
  const detailFields = new Map<string, Set<string>>();
  for (const artifact of artifacts) {
    const policy = parseRecordLinkagePolicy(artifact);
    identities.add(policy.detailId);
    for (const key of policy.keys) {
      identities.add(key.detail);
      const fields = detailFields.get(key.record) ?? new Set<string>();
      fields.add(key.detail);
      detailFields.set(key.record, fields);
    }
  }
  return (input: unknown) => {
    const { record, details } = parseRecordLinkageInput(input);
    const keys = new Set<string>();
    function add(field: string, value: unknown) {
      if (isRecordLinkageIdentifier(value)) keys.add(JSON.stringify([field, value]));
    }
    for (const [name, value] of Object.entries(record)) {
      for (const field of detailFields.get(name) ?? []) add(field, value);
    }
    for (const detail of details) {
      for (const [field, value] of Object.entries(detail)) if (identities.has(field)) add(field, value);
    }
    return keys;
  };
}

export function improvementCohorts(domain: ImprovementDomain, artifacts: readonly unknown[]) {
  if (domain !== "record-linkage") return {
    identified: (_entry: CohortInput) => true,
    overlap: (left: CohortInput, right: CohortInput) => sameImprovementCohort(left, right, domain),
  };
  const project = linkageSourceProjection(artifacts);
  const cache = new WeakMap<CohortInput, Set<string>>();
  function sources(entry: CohortInput) {
    let keys = cache.get(entry);
    if (!keys) {
      try {
        keys = project(entry.input);
      } catch {
        // A failed run can carry a malformed input. It cannot establish a source identity.
        keys = new Set();
      }
      cache.set(entry, keys);
    }
    return keys;
  }
  return {
    identified: (entry: CohortInput) => sources(entry).size > 0,
    overlap: (left: CohortInput, right: CohortInput) => {
      if (left.id !== undefined && left.id === right.id) return true;
      const a = sources(left), b = sources(right);
      if (!a.size && !b.size) return true;
      for (const key of a) if (b.has(key)) return true;
      return false;
    },
  };
}

export function improvementLineage(state: Ledger, release: Release) {
  const releases = new Map(state.releases.map((entry) => [entry.id, entry]));
  const result: Release[] = [];
  for (let ancestor: Release | undefined = release; ancestor; ancestor = releases.get(ancestor.parent ?? "")) {
    result.push(ancestor);
  }
  return result.reverse();
}

export function releaseCohorts(state: Ledger, parent: Release, candidates: unknown[] = []) {
  const policies = state.domain === "record-linkage"
    ? [...improvementLineage(state, parent).map(release => release.artifact), ...candidates] : [];
  return improvementCohorts(state.domain, policies);
}

/** Reviewed data-quality examples must be independent on fields the declared policies can observe. */
export function reviewedCohorts(state: Ledger, parent: Release, candidates: unknown[]) {
  if (state.domain !== "data-quality") return releaseCohorts(state, parent, candidates);
  // Keys absent from every declared quality check cannot distinguish two review samples.
  const fields = new Set([parent.artifact, ...candidates].flatMap(policy =>
    (policy as DataQualityArtifactV1).checks.map(check => check.field)));
  const cache = new WeakMap<CohortInput, string>();
  function projection(row: CohortInput) {
    let identity = cache.get(row);
    if (!identity && row.input !== null && typeof row.input === "object" && !Array.isArray(row.input)) {
      identity = inputIdentity(Object.fromEntries(Object.entries(row.input).filter(([key]) => fields.has(key))));
      cache.set(row, identity);
    }
    return identity;
  }
  return {
    identified: (row: CohortInput) => projection(row) !== undefined,
    overlap: (left: CohortInput, right: CohortInput) =>
      (left.id !== undefined && left.id === right.id) || projection(left) === projection(right),
  };
}

/** Compare execution inputs independently of capture paths and metadata the evaluator ignores. */
export function sameImprovementCohort(left: CohortInput, right: CohortInput, domain?: ImprovementDomain) {
  if (domain === "record-linkage") throw new Error("Use the declared record-linkage cohort policy.");
  if (domain === "workflow") {
    if (left.id !== undefined && left.id === right.id) return true;
    try {
      return isDeepStrictEqual(workflowRoutingFeatures(left.input), workflowRoutingFeatures(right.input));
    } catch {
      // Malformed tickets cannot establish independent workflow qualification.
      return true;
    }
  }
  if ((left.id !== undefined && left.id === right.id) || canonicalInput(left.input) === canonicalInput(right.input)) return true;
  // Repackaging a module changes the file digest, but supplies the same ELF
  // bytes. Also match a raw-file case that recorded only its artifact digest.
  const aSource = capturedArtifactSource(left.input), bSource = capturedArtifactSource(right.input);
  if (aSource?.moduleImage && (aSource.moduleImage === bSource?.moduleImage
    || aSource.moduleImage === (right.provenance?.artifactSha256 ?? bSource?.file))) return true;
  if (bSource?.moduleImage && bSource.moduleImage === (left.provenance?.artifactSha256 ?? aSource?.file)) return true;
  if (left.provenance && right.provenance) {
    if (left.provenance.artifactSha256 === right.provenance.artifactSha256) return true;
    // The 0.2 REA capture and native JavaScript observer hash different tree representations.
    if (!crossJavaScriptProviders(left.provenance, right.provenance)) return false;
  }
  const a = observationIdentity(left.input);
  const b = observationIdentity(right.input);
  const leftArtifact = left.provenance?.artifactSha256 ?? a.artifact;
  const rightArtifact = right.provenance?.artifactSha256 ?? b.artifact;
  return (leftArtifact !== undefined && leftArtifact === rightArtifact)
    || (a.sources !== undefined && a.sources === b.sources);
}

export function validExecutionIdentity(value: unknown): value is ExecutionIdentity {
  return object(value) && Object.keys(value).length === 2
    && typeof value.evaluator === "string" && digestPattern.test(value.evaluator)
    && typeof value.runtime === "string" && digestPattern.test(value.runtime);
}

async function runtimeIdentity() {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(process.execPath)) hash.update(chunk);
  return digestImprovement(encodeImprovement({
    contract: "ta-improvement-execution@1", versions: process.versions, platform: process.platform,
    architecture: process.arch, executableSha256: hash.digest("hex"),
  }));
}

let currentExecution: Promise<ExecutionIdentity> | undefined;

export function improvementExecutionIdentity() {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return currentExecution ??= (async () => {
    const [runtime, modules] = await Promise.all([
      runtimeIdentity(),
      Promise.all(["improvement", "improvement-domains", "improvement-identity", "record-linkage"].map(async (name) =>
        digestImprovement(await readFile(new URL(name + extension, import.meta.url))))),
    ]);
    return { runtime, evaluator: digestImprovement(encodeImprovement({ contract: "ta-improvement-evaluator@1", runtime, modules })) };
  })();
}
