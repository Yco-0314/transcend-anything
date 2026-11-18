import { isDeepStrictEqual } from "node:util";
import { executeImprovement, validateImprovementArtifact } from "./improvement-domains.ts";
import { findFeedbackWindowSites, type CollectionEditKind } from "./javascript-source.ts";
import type { FeedbackWindowSite } from "./javascript-window-sites.ts";

export const feedbackWindowMethod = "feedback-guided-windows-v1";
export type FeedbackWindowPlanning = { sites: number; reviewed: number; probes: number; failedProbes: number; proposed: number };
type Coding = { source: string; entrypoint: string };
type Development = { runId: string; input: unknown; expected?: unknown; output?: unknown };
type ArrayCorrection = { path: string[]; before: unknown[]; expected: unknown[] };
type EditClass = CollectionEditKind | "shift";

const maxProbes = 64;
const maxElements = 4096;
export const feedbackWindowDefaultOrder: readonly CollectionEditKind[] = ["one-more-item", "one-fewer-item", "all-items"];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateFeedbackWindowPlanning(value: unknown, attempts: number) {
  const count = (n: unknown, max: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max;
  if (!record(value) || Object.keys(value).length !== 5 || !count(value.reviewed, 100) || !count(value.sites, 8)
      || !count(value.probes, maxProbes) || !count(value.failedProbes, Number(value.probes)) || !count(value.proposed, 10)
      || value.proposed !== attempts || (Number(value.probes) > 0 && (!value.sites || !value.reviewed))
      || Number(value.probes) - Number(value.failedProbes) < attempts * Number(value.reviewed)
      || (attempts > 0 && (!value.sites || !value.reviewed))) throw new Error("Invalid feedback window planning evidence.");
}

function differences(before: unknown, expected: unknown) {
  const results: ArrayCorrection[] = [];
  function visit(a: unknown, b: unknown, path: string[]) {
    if (results.length >= 8) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (b.length <= maxElements && !isDeepStrictEqual(a, b)) results.push({ path, before: a, expected: b });
    } else if (record(a) && record(b)) {
      for (const key of Object.keys(b)) if (Object.hasOwn(a, key)) visit(a[key], b[key], [...path, key]);
    }
  }
  visit(before, expected, []);
  return results;
}

function readPath(output: unknown, path: readonly string[]) {
  for (const key of path) {
    if (!record(output) || !Object.hasOwn(output, key)) return;
    output = output[key];
  }
  return output;
}

// Find bounded contiguous matches in linear comparisons, including repeated array values.
function spans(full: unknown[], wanted: unknown[], oldStart: number): number[] {
  if (!wanted.length) return [oldStart];
  if (wanted.length > full.length) return [];
  const prefix = Array<number>(wanted.length).fill(0);
  function advance(length: number, item: unknown) {
    while (length && !isDeepStrictEqual(wanted[length], item)) length = prefix[length - 1];
    return length + Number(isDeepStrictEqual(wanted[length], item));
  }
  for (let i = 1; i < wanted.length; i++) prefix[i] = advance(prefix[i - 1], wanted[i]);
  const matches: number[] = [];
  let length = 0;
  for (let i = 0; i < full.length; i++) {
    length = advance(length, full[i]);
    if (length === wanted.length) {
      const start = i - length + 1;
      if (start === oldStart) matches.unshift(start);
      else if (matches.length < 8) matches.push(start);
      length = prefix[length - 1];
    }
  }
  return matches.slice(0, 8);
}

function change(source: string, site: FeedbackWindowSite, start: number, end?: number) {
  const { first, second } = site;
  let tail = source.slice(first.end);
  if (second && second.value !== end) {
    tail = source.slice(first.end, second.start) + (end === undefined ? "void 0" : String(end)) + source.slice(second.end);
  } else if (!second && end !== undefined) {
    tail = ", " + end + tail;
  }
  return source.slice(0, first.start) + (first.value === start ? source.slice(first.start, first.end) : String(start)) + tail;
}

function clamp(index: number, length: number) {
  return index < 0 ? Math.max(0, length + index) : Math.min(index, length);
}

function infer(source: string, site: FeedbackWindowSite, open: unknown, corrections: ArrayCorrection[]) {
  const options = new Map<string, EditClass>();
  for (const { before, expected, path } of corrections) {
    const full = readPath(open, path);
    if (!Array.isArray(full) || full.length > maxElements) continue;
    const oldStart = clamp(site.first.value, full.length);
    for (const left of spans(full, expected, oldStart)) {
      const right = left + expected.length;
      const start = left === oldStart ? site.first.value : site.first.value < 0 && left < full.length ? left - full.length : left;
      let end: number | undefined = right;
      if (site.second) {
        if (clamp(site.second.value, full.length) === right) end = site.second.value;
        else if (site.second.value < 0 && right < full.length) end = right - full.length;
      } else if (right === full.length) end = undefined;
      const kind = expected.length === before.length ? "shift"
        : expected.length < before.length ? "one-fewer-item" : "one-more-item";
      options.set(change(source, site, start, end), kind);
      if (right === full.length) {
        const unboundedStart = left === 0 && site.first.value < 0 ? 0 : start;
        const unbounded = change(source, site, unboundedStart, undefined);
        if (!options.has(unbounded)) options.set(unbounded, "all-items");
      }
    }
  }
  return options;
}

/** Expose one site's full result on a known correction, then check inferred bounds on every reviewed input. */
export async function proposeFeedbackWindows(artifact: Coding, development: readonly Development[], budget: number,
  order: readonly CollectionEditKind[] = []) {
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 10) throw new Error("Invalid feedback window proposal budget.");
  validateImprovementArtifact("coding", artifact);
  const reviewed = development.filter(item => Object.hasOwn(item, "expected"));
  if (reviewed.length > 100) throw new Error("Too many corrected development runs.");
  const planning: FeedbackWindowPlanning = { reviewed: reviewed.length, sites: 0, probes: 0, failedProbes: 0, proposed: 0 };
  const candidates: Coding[] = [];
  const result = { candidates, planning };
  if (reviewed.length > maxProbes) return result;
  const witnesses = reviewed.flatMap(item => {
    if (!record(item.output) || item.output.status !== "returned") return [];
    const corrections = differences(item.output.output, item.expected);
    return corrections.length ? [{ item, before: item.output.output, corrections }] : [];
  });
  if (!witnesses.length) return result;
  const sites = findFeedbackWindowSites(artifact.source);
  planning.sites = sites.length;
  // Each cached verdict represents a real execution. Reuse it when an opening
  // probe is itself an inferred candidate, or a later witness suggests the same edit.
  const verdicts = new Map<string, Map<Development, boolean>>();
  const tried = new Set<string>();
  async function probe(source: string, item: Development) {
    planning.probes++;
    let output: unknown;
    try {
      output = await executeImprovement("coding", { ...artifact, source }, item.input);
    } catch {
      planning.failedProbes++;
    }
    const inputs = verdicts.get(source) ?? new Map<Development, boolean>();
    inputs.set(item, output !== undefined && isDeepStrictEqual(output, item.expected));
    verdicts.set(source, inputs);
    return output;
  }
  const ranking: EditClass[] = [...new Set([...order, ...feedbackWindowDefaultOrder]), "shift"];
  for (const { item, before, corrections } of witnesses) {
    const options = new Map<string, EditClass>();
    for (const site of sites) {
      const expanded = change(artifact.source, site, 0, undefined);
      if (expanded !== artifact.source && planning.probes === maxProbes) break;
      const output = expanded === artifact.source ? before : await probe(expanded, item);
      for (const [source, kind] of infer(artifact.source, site, output, corrections)) {
        if (tried.size + options.size >= 64) break;
        if (source !== artifact.source && !tried.has(source) && !options.has(source)
            && Buffer.byteLength(source) <= 256 * 1024) options.set(source, kind);
      }
    }
    const ordered = [...options].sort((a, b) => ranking.indexOf(a[1]) - ranking.indexOf(b[1]));
    for (const [source] of ordered) {
      tried.add(source);
      let passed = true;
      for (const example of reviewed) {
        if (!verdicts.get(source)?.has(example)) {
          if (planning.probes === maxProbes) return result;
          await probe(source, example);
        }
        if (!verdicts.get(source)!.get(example)) { passed = false; break; }
      }
      if (passed) {
        candidates.push({ ...artifact, source });
        planning.proposed++;
        if (candidates.length === budget) return result;
      }
    }
    // A short batch may be compatible with both its exact length and an open
    // endpoint. A longer correction can supply a third bound when both fail.
    if (candidates.length || planning.probes === maxProbes || tried.size === 64) break;
  }
  return result;
}
