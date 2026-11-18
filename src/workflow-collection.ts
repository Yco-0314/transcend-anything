import { dirname, join, resolve } from "node:path";

import { cleanCollectionText, scanTextSource, type TextLocation, type TextSource } from "./collection-source.ts";
import { workflowRoutingFeatures } from "./improvement-domains.ts";
import { digestImprovement, encodeImprovement, gitImprovementStore, improvementStoreRef, readImprovementStoreState } from "./improvement-store.ts";
import { proposalContext, readImprovementLedger, validateLedger, type Ledger } from "./improvement.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";

type Sample = { id: string; topic: string; text: string; source: TextLocation };
type Need = { topic: string; cohorts: Set<string>; queues: Set<string | null>; samples: Sample[] };
const maxTotalBytes = 512 * 1024 * 1024;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sampleId = (topic: string, text: string) => digestImprovement(JSON.stringify([topic, text]));

function parseManifest(bytes: Buffer) {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!record(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)
      || Object.keys(value).length !== (value.schemaVersion === 1 ? 3 : 4) || typeof value.budget !== "number"
      || !Number.isSafeInteger(value.budget) || value.budget < 1 || value.budget > 128
      || !Array.isArray(value.sources) || !value.sources.length || value.sources.length > 32) {
    throw new Error("Collection requires a versioned manifest, budget from 1 to 128, and 1 to 32 local sources.");
  }
  const exploreBudget = value.schemaVersion === 1 ? 0 : value.exploreBudget;
  if (typeof exploreBudget !== "number" || !Number.isInteger(exploreBudget)
      || (value.schemaVersion === 2 && exploreBudget < 1) || exploreBudget > value.budget) {
    throw new Error("Version 2 requires an exploration budget from 1 through the total review budget.");
  }
  const ids = new Set<string>(), paths = new Set<string>();
  const sources = value.sources.map((entry): TextSource => {
    if (!record(entry) || Object.keys(entry).length !== 3 || typeof entry.id !== "string" || !/^[a-z][a-z0-9-]{0,62}$/u.test(entry.id)
        || typeof entry.path !== "string" || !/^[\w-][\w.-]{0,119}\.jsonl$/u.test(entry.path)
        || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(entry.sha256)
        || ids.has(entry.id) || paths.has(entry.path)) throw new Error("Invalid or repeated collection source.");
    ids.add(entry.id);
    paths.add(entry.path);
    return { id: entry.id, path: entry.path, sha256: entry.sha256 };
  });
  return { sources, budget: value.budget, exploreBudget };
}

function collectionNeeds(development: ReturnType<typeof proposalContext>["development"]) {
  const needs = new Map<string, Need>();
  for (const { input, expected } of development) {
    if (!record(input) || typeof input.topic !== "string") continue;
    const topic = input.topic;
    let need = needs.get(topic);
    if (!need) {
      if (needs.size >= 64) throw new Error("Collection supports up to 64 topics with reviewed failures.");
      need = { topic, cohorts: new Set(), queues: new Set(), samples: [] };
      needs.set(topic, need);
    }
    // Match the routing domain's cohort identity, which ignores free text and ticket IDs.
    need.cohorts.add(JSON.stringify(workflowRoutingFeatures(input)));
    const queue = record(expected) && Object.keys(expected).length === 1 && typeof expected.queue === "string"
      && expected.queue.length <= 256 && expected.queue.trim() ? expected.queue : null;
    need.queues.add(queue);
  }
  return needs;
}

function offer(rows: Sample[], sample: Sample, budget: number) {
  if (rows.length === budget && sample.id >= rows[rows.length - 1].id) return;
  const at = rows.findIndex(({ id }) => id >= sample.id);
  if (at < 0) rows.push(sample);
  else if (rows[at].id !== sample.id) rows.splice(at, 0, sample);
  if (rows.length > budget) rows.pop();
}

function explorationPool(budget: number) {
  const representatives = new Map<string, Sample>();
  const extras: Sample[] = [];
  let largestTopic = "";
  return {
    add(sample: Sample) {
      offer(extras, sample, budget);
      const key = digestImprovement(sample.topic);
      if (representatives.size === budget && key > largestTopic) return;
      const previous = representatives.get(key);
      if (previous) {
        if (sample.id < previous.id) representatives.set(key, sample);
        return;
      }
      if (representatives.size === budget) representatives.delete(largestTopic);
      representatives.set(key, sample);
      largestTopic = [...representatives.keys()].reduce((a, b) => a > b ? a : b);
    },
    selected() {
      const first = [...representatives].sort(([a], [b]) => compareText(a, b)).map(([, sample]) => sample);
      const ids = new Set(first.map(({ id }) => id));
      return first.concat(extras.filter(({ id }) => !ids.has(id)).slice(0, budget - first.length));
    },
  };
}

async function collect(state: Ledger, ledgerId: string, manifestBytes: Buffer, sourceDirectory: string) {
  if (state.domain !== "workflow") throw new Error("Text collection requires a workflow routing object.");
  const { sources, budget, exploreBudget } = parseManifest(manifestBytes);
  const needs = collectionNeeds(proposalContext(state).development);
  const exploration = exploreBudget ? explorationPool(exploreBudget) : null;
  const known = new Set<string>();
  for (const { input } of [...state.cases, ...state.runs]) {
    if (record(input) && typeof input.text === "string" && typeof input.topic === "string" && (exploration || needs.has(input.topic))) {
      known.add(sampleId(input.topic, cleanCollectionText(input.text)));
    }
  }

  const scanned = [];
  let bytesLeft = maxTotalBytes;
  for (const source of needs.size || exploration ? sources : []) {
    const receipt = await scanTextSource(resolve(sourceDirectory, source.path), source, bytesLeft, (topic, text, location) => {
      const need = needs.get(topic);
      if (!need && !exploration) return;
      const id = sampleId(topic, text);
      if (known.has(id)) return;
      const sample = { id, topic, text, source: location };
      if (need) offer(need.samples, sample, budget);
      else exploration!.add(sample);
    });
    scanned.push(receipt);
    bytesLeft -= receipt.bytes;
  }

  const ordered = [...needs.values()].sort((a, b) => b.cohorts.size - a.cohorts.size || compareText(a.topic, b.topic));
  const demand = ordered.map(({ topic, cohorts, queues }) => ({
    topic, failureCohorts: cohorts.size, suggestedQueue: queues.size === 1 ? [...queues][0] : null,
  }));
  const rows = [];
  const exploratory = exploration?.selected() ?? [];
  const targetedBudget = budget - exploratory.length;
  for (let depth = 0; rows.length < targetedBudget && ordered.some((need) => depth < need.samples.length); depth++) {
    for (const [index, need] of ordered.entries()) {
      if (rows.length === targetedBudget) break;
      if (depth < need.samples.length) rows.push({ ...need.samples[depth], suggestedQueue: demand[index].suggestedQueue,
        ...(exploration ? { reason: "reviewed-failure" } : {}) });
    }
  }
  for (const sample of exploratory) rows.push({ ...sample, suggestedQueue: null, reason: "exploration" });
  return { schemaVersion: exploration ? 2 : 1, method: exploration ? "routing-text-collection@2" : "routing-text-collection@1",
    objectId: state.objectId, ledgerId, releaseId: state.active, manifestSha256: digestImprovement(manifestBytes),
    budget, ...(exploration ? { exploreBudget } : {}), sources: scanned, demand, rows };
}

export async function collectWorkflowText(workspace: string, objectId: string, manifestPath: string) {
  const { id, state } = await readImprovementLedger(workspace, objectId);
  const manifestBytes = await readBounded(manifestPath, 64 * 1024);
  const report = await collect(state, id, manifestBytes, dirname(manifestPath));
  const raw = encodeImprovement(report);
  const runDirectory = await writeLocalArchive(workspace, "workflow-collection", {
    "manifest.json": manifestBytes, "report.json": raw,
  });
  return { runDirectory, report, reportSha256: digestImprovement(raw) };
}

export async function verifiedWorkflowCollection(workspace: string, directory: string, sourceDirectory: string, reportSha256: string) {
  const raw = await readBounded(join(directory, "report.json"), 8 * 1024 * 1024);
  if (digestImprovement(raw) !== reportSha256) throw new Error("Collection report digest differs.");
  const saved: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!record(saved) || typeof saved.objectId !== "string" || typeof saved.ledgerId !== "string"
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(saved.ledgerId)) throw new Error("Invalid collection ledger identity.");
  await gitImprovementStore(workspace, ["merge-base", "--is-ancestor", saved.ledgerId, improvementStoreRef(saved.objectId)]);
  const state = await readImprovementStoreState(workspace, saved.ledgerId);
  validateLedger(state, saved.objectId);
  const report = await collect(state, saved.ledgerId, await readBounded(join(directory, "manifest.json"), 64 * 1024), sourceDirectory);
  if (!raw.equals(Buffer.from(encodeImprovement(report)))) throw new Error("Replayed collection differs from the recorded selection.");
  return { report, release: state.releases.find((entry) => entry.id === state.active)! };
}

export async function replayWorkflowCollection(workspace: string, directory: string, sourceDirectory: string, reportSha256: string) {
  const { report } = await verifiedWorkflowCollection(workspace, directory, sourceDirectory, reportSha256);
  return { reportSha256, report };
}
