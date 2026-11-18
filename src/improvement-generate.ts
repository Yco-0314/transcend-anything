import { isDeepStrictEqual } from "node:util";

import { validateImprovementArtifact, type DataQualityArtifactV1, type ImprovementDomain } from "./improvement-domains.ts";
import { proposedCollectionSources, proposedOperatorSources, type CollectionEditKind } from "./javascript-source.ts";
import { collectionMethod } from "./collection-search-history.ts";
import type { RecordLinkagePolicy } from "./record-linkage.ts";
import { linkageMethod, proposeLinkageKeys } from "./record-linkage-proposals.ts";

type Row = Record<string, unknown>;
type Development = { runId: string; input: unknown; expected?: unknown; output?: unknown };
type ProposalContext = {
  domain: ImprovementDomain;
  release: { id: string; artifact: unknown };
  development: readonly Development[];
};
type Match = Record<string, string | boolean>;
type Rule = { when: Match; then: { queue: string } | { followUp: string } };
type Workflow = { defaultQueue: string; rules: Rule[] };
type Coding = { entrypoint: string; source: string };

function record(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

function workflowAction(expected: unknown): Rule["then"] | undefined {
  if (!record(expected) || Object.keys(expected).length !== 1) return;
  if (label(expected.queue)) return { queue: expected.queue };
  if (label(expected.followUp)) return { followUp: expected.followUp };
}

function workflowCandidates(artifact: Workflow, examples: Development[]): Workflow[] {
  const corrections = examples.flatMap(({ input, expected }) => {
    const then = workflowAction(expected);
    if (!record(input) || then === undefined) return [];
    const fields: Match = {};
    for (const key of ["topic", "requestedQueue", "priority"]) {
      if (label(input[key])) fields[key] = input[key];
    }
    const ticket = { ...fields, hasOrderId: label(input.orderId) };
    const directQueue = "queue" in then && then.queue === fields.requestedQueue;
    const field = directQueue ? "requestedQueue" : ["topic", "requestedQueue", "priority"].find((key) => Object.hasOwn(fields, key));
    if (field === undefined) return [];
    const primary = { [field]: fields[field] };
    const scoped = field === "topic" ? { ...primary, hasOrderId: ticket.hasOrderId } : primary;
    return [{ then, ticket, matches: [scoped, ticket, primary] }];
  });
  if (corrections.length === 0) return [];

  const candidates = [];
  for (const variant of [0, 1, 2]) {
    const rules = [...artifact.rules];
    for (const { then, ticket, matches } of corrections) {
      const when = matches[variant];
      const firstMatch = rules.findIndex((rule) => Object.entries(rule.when).every(([key, value]) => ticket[key] === value));
      const first = rules[firstMatch];
      if (first && isDeepStrictEqual(first.then, then)) continue;
      if (first && isDeepStrictEqual(first.when, when)) rules[firstMatch] = { when, then };
      else if (rules.length < 128) rules.splice(firstMatch < 0 ? rules.length : firstMatch, 0, { when, then });
    }
    candidates.push({ ...artifact, rules });
  }
  return candidates;
}

const literalClasses = ["relative", "package", "nodeProtocol"] as const;
type LiteralClass = (typeof literalClasses)[number];
const specifierSyntax = {
  relative: /^\.\.?\//u,
  package: /^(?:@[\w.-]+\/)?[\w][\w.-]*(?:\/[\w.-]+)*$/u,
  nodeProtocol: /^node:/u,
} satisfies Record<LiteralClass, RegExp>;
const literalVariants = literalClasses.reduce<LiteralClass[][]>((variants, added) =>
  [...variants, ...variants.map((classes) => [...classes, added])], [[]],
).sort((left, right) => left.length - right.length);

// The editor recognizes the projector's dynamic-import block and the exact variants it emits.
// Feedback can select a predicate. No feedback text is used as module source.
function projectionBranch(classes: readonly LiteralClass[], indent: string): string {
  const condition = classes.map((key) => `${specifierSyntax[key]}.test(specifier)`).join(" || ");
  return [
    [2, 'if (kind === "dynamic-import") {'],
    ...(condition ? [[3, `if (specifier !== null && (${condition})) edges.push({ kind, file, specifier, imported, exported, evidence });`]] : []),
    [3, 'if (specifier === null) {'],
    [4, 'unknowns.push({ file, reason: "dynamic-import-target", evidence });'],
    [3, "}"],
    [3, "continue;"],
    [2, "}"],
  ].map(([depth, line]) => indent.repeat(Number(depth)) + line).join("\n");
}

function correctionClasses(example: Development, current: readonly LiteralClass[]) {
  const { input, output, expected } = example;
  if (!record(input) || !record(input.facts) || !Array.isArray(input.facts.links) || !record(input.policy)
      || !record(output) || output.status !== "returned" || !record(output.output) || !record(expected)) return [];
  const before = output.output;
  const { facts, policy } = input;
  if (before.provider !== facts.provider || before.sourceEvidenceId !== facts.sourceEvidenceId
      || !Array.isArray(before.edges) || !Array.isArray(expected.edges) || before.edges.length >= expected.edges.length) return [];

  function projectedEdges(classes: readonly LiteralClass[]) {
    return (facts.links as unknown[]).filter((link) => {
      if (!record(link) || typeof link.specifier !== "string") return false;
      if (link.kind === "dynamic-import") return classes.some((key) => specifierSyntax[key].test(link.specifier as string));
      return (link.kind === "import" || (link.kind === "named-reexport" && policy.namedReexports === true))
        && typeof link.imported === "string";
    });
  }

  if (!isDeepStrictEqual(before.edges, projectedEdges(current))) return [];
  const options = literalVariants.filter((classes) => classes.length > 0 && classes.every((key) => !current.includes(key)));
  return options.find((added) => isDeepStrictEqual(expected, { ...before, edges: projectedEdges([...current, ...added]) })) ?? [];
}

function codingCandidates(artifact: Coding, examples: Development[]): Coding[] {
  const possible = ["  ", "    "].flatMap((indent) => literalVariants.map((classes) => ({ indent, classes })));
  const current = possible.find(({ classes, indent }) => {
    const branch = projectionBranch(classes, indent);
    const first = artifact.source.indexOf(branch);
    return first >= 0 && (first === 0 || artifact.source[first - 1] === "\n") && first === artifact.source.lastIndexOf(branch);
  });
  if (current === undefined) return [];
  const { classes, indent } = current;
  const additions = examples.map((example) => correctionClasses(example, classes)).filter((items) => items.length > 0);
  if (additions.length === 0) return [];
  const candidates = [additions.flat(), ...additions];
  return candidates.map((added) => {
    const variant = literalClasses.filter((key) => classes.includes(key) || added.includes(key));
    return { ...artifact, source: artifact.source.replace(projectionBranch(classes, indent), () => projectionBranch(variant, indent)) };
  });
}

function hasCorrectedCodingFailure({ output, expected }: Development) {
  return record(output) && output.status === "returned" && !isDeepStrictEqual(output.output, expected);
}

function changedCollection(before: unknown, after: unknown): boolean {
  if (Array.isArray(before) && Array.isArray(after)) return !isDeepStrictEqual(before, after);
  return record(before) && record(after) && Object.keys(before).some((key) =>
    Object.hasOwn(after, key) && changedCollection(before[key], after[key]));
}

const category = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

function qualityFailures(value: unknown): string[] | undefined {
  if (!record(value) || Object.keys(value).length !== 2 || !Array.isArray(value.failures)
      || !value.failures.every(label) || new Set(value.failures).size !== value.failures.length
      || value.valid !== (value.failures.length === 0)) return;
  return value.failures;
}

function dataQualityCandidates(artifact: DataQualityArtifactV1, examples: Development[]): DataQualityArtifactV1[] {
  const checkOrder = artifact.checks.map(({ id }) => id);
  const corrections = examples.flatMap(({ input, output, expected }) => {
    if (!record(input) || !record(output) || output.status !== "returned") return [];
    const before = qualityFailures(output.output);
    const after = qualityFailures(expected);
    if (!before || !after) return [];
    const inCheckOrder = isDeepStrictEqual(checkOrder.filter((id) => after.includes(id)), after);
    return [{ input, before, after, inCheckOrder }];
  });
  let changed = false;
  const checks = artifact.checks.map((check) => {
    if (check.kind !== "enum") return check;
    const allowsCategoryAdditions = check.values.every((value) => typeof value === "string" && category.test(value));
    const additions = new Set<string>();
    const removals = new Set<unknown>();
    const expectedPasses = new Set<unknown>();
    const expectedFailures = new Set<unknown>();
    for (const { input, before, after, inCheckOrder } of corrections) {
      if (!Object.hasOwn(input, check.field)) continue;
      const value = input[check.field];
      const listed = check.values.some((entry) => entry === value);
      const failedBefore = before.includes(check.id);
      const failedAfter = after.includes(check.id);
      if (failedAfter) expectedFailures.add(value);
      else expectedPasses.add(value);

      if (listed && failedAfter && !failedBefore && inCheckOrder
          && isDeepStrictEqual(after.filter((id) => id !== check.id), before)) {
        removals.add(value);
      } else if (!listed && allowsCategoryAdditions && typeof value === "string" && category.test(value)
          && failedBefore && !failedAfter && isDeepStrictEqual(before.filter((id) => id !== check.id), after)) {
        additions.add(value);
      }
    }
    const kept = check.values.filter((value) => !removals.has(value) || expectedPasses.has(value));
    const added = [...additions].filter((value) => !expectedFailures.has(value)).sort();
    const values = [...kept, ...added];
    if ((kept.length === check.values.length && added.length === 0) || values.length < 1 || values.length > 128) return check;
    changed = true;
    return { ...check, values };
  });
  return changed ? [{ ...artifact, checks }] : [];
}

/** Propose bounded edits from corrected development runs for the active release. */
export function generateImprovementCandidates({ domain, release, development }: ProposalContext, budget = 4,
  order?: readonly CollectionEditKind[]) {
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 10) throw new Error("Invalid improvement generation budget (1–10).");
  validateImprovementArtifact(domain, release.artifact);
  const examples = development.filter((item) => Object.hasOwn(item, "expected"));
  if (examples.length > 100) throw new Error("Development correction count exceeds the candidate generation budget.");
  if (domain === "record-linkage") {
    const { candidates, planning } = proposeLinkageKeys(release.artifact as RecordLinkagePolicy, examples);
    return { parent: release.id, budget, method: linkageMethod, candidates, linkage: planning,
      developmentRuns: examples.map(({ runId }) => runId) };
  }
  let method = { workflow: "corrected-routing-rules-v1", coding: "corrected-import-projection-v1",
    "data-quality": "corrected-data-quality-enum-v2" }[domain];
  let attempts = domain === "workflow" ? workflowCandidates(release.artifact as Workflow, examples)
    : domain === "coding" ? codingCandidates(release.artifact as Coding, examples)
      : dataQualityCandidates(release.artifact as DataQualityArtifactV1, examples);
  if (domain === "coding" && !attempts.length && examples.some(hasCorrectedCodingFailure)) {
    const artifact = release.artifact as Coding;
    if (artifact.source.includes("/* ta:edit */")) {
      method = "corrected-annotated-operators-v1";
      attempts = proposedOperatorSources(artifact.source, budget).map((source) => ({ ...artifact, source }));
    }
    if (!attempts.length && examples.some(({ output, expected }) =>
      record(output) && output.status === "returned" && changedCollection(output.output, expected))) {
      const edits = proposedCollectionSources(artifact.source, budget, order);
      if (edits.length) return { parent: release.id, budget, method: collectionMethod,
        candidates: edits.map(({ source }) => ({ ...artifact, source })), edits: edits.map(({ kind }) => kind),
        developmentRuns: examples.map(({ runId }) => runId) };
    }
  }
  const candidates: (Workflow | Coding | DataQualityArtifactV1)[] = [];
  for (const candidate of attempts) {
    if (isDeepStrictEqual(candidate, release.artifact) || candidates.some((item) => isDeepStrictEqual(item, candidate))) continue;
    validateImprovementArtifact(domain, candidate);
    candidates.push(structuredClone(candidate));
    if (candidates.length === budget) break;
  }
  return { parent: release.id, budget, candidates, method, developmentRuns: examples.map(({ runId }) => runId) };
}
