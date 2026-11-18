import { createHash } from "node:crypto";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

import { observeJavaScript } from "./javascript-source.ts";
import type { Analysis, EvidenceFacts, ObservedLink, Policy, SourceEvidence } from "./types.ts";

export { decodeTaEvidence, JAVASCRIPT_EVIDENCE_PROVIDER, observeJavaScript } from "./javascript-source.ts";

interface SourcePoint {
  line: number;
  column: number;
}

interface SourceRange {
  kind: "source-range";
  source: string;
  start: SourcePoint;
  end: SourcePoint;
}

interface GraphEdge {
  relation: string;
  properties: {
    module_link_kind?: string;
    kind?: string;
    resolution_mode?: string;
    resolution_status?: string | null;
    specifier?: string | null;
    imported_name?: string | null;
    exported_name?: string | null;
  };
  evidence: {
    artifact: { available: boolean; sha256?: string };
    location: { available: boolean; value?: SourceRange };
  };
}

interface ReaEvidence {
  evidence_id: string;
  normalized_result: {
    graph: { coverage: { status: string }; edges: GraphEdge[] };
    statistics: { parse_failures: number; skipped_javascript_files: number; invalid_utf8_files: number };
  };
}

function byteOffset(source: string, lineStarts: number[], point: SourcePoint): number {
  const start = lineStarts[point.line - 1];
  const index = start + point.column;
  const nextLine = lineStarts[point.line] ?? source.length;
  if (!Number.isInteger(index) || point.column < 0 || index > nextLine) {
    throw new Error("REA returned an invalid source coordinate.");
  }
  return Buffer.byteLength(source.slice(0, index));
}

async function readSource(root: string, file: string, sha256: string) {
  const path = await realpath(resolve(root, file));
  const relativePath = relative(root, path);
  if (
    !relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`)
    || isAbsolute(relativePath) || !(await stat(path)).isFile()
  ) {
    throw new Error("REA evidence referenced a non-file or a path outside the input directory.");
  }
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`Source changed since extraction: ${file}`);
  }
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const lineStarts = [0];
  for (const newline of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) {
    lineStarts.push(newline.index + newline[0].length);
  }
  return { source, lineStarts };
}

async function extract(
  directory: string,
  metrics: ExtractionMetrics,
  evidenceDirectory?: string,
): Promise<EvidenceFacts> {
  const started = performance.now();
  metrics.calls += 1;
  let observation: ReturnType<typeof observeJavaScript>;
  try {
    observation = observeJavaScript(directory);
  } finally {
    metrics.extractMs += performance.now() - started;
  }
  const { facts, raw } = observation;
  metrics.rawBytes += Buffer.byteLength(raw);
  if (evidenceDirectory !== undefined) {
    await writeFile(join(evidenceDirectory, `${facts.sourceEvidenceId}.json`), raw);
  }
  return facts;
}

export async function decodeReaEvidence(directory: string, raw: string, provider = "rea-agents@6.9.0"): Promise<EvidenceFacts> {
  const root = await realpath(directory);
  const observation = JSON.parse(raw) as ReaEvidence;
  if (!/^ev_[0-9a-f]{64}$/.test(observation.evidence_id)) throw new Error("Invalid REA evidence ID.");
  const { graph, statistics } = observation.normalized_result;
  if (
    graph.coverage.status !== "complete" || statistics.parse_failures !== 0
    || statistics.invalid_utf8_files !== 0 || statistics.skipped_javascript_files !== 0
  ) {
    throw new Error(`REA did not complete static analysis (coverage ${graph.coverage.status}, `
      + `${statistics.parse_failures} parse failures, ${statistics.skipped_javascript_files} skipped files, `
      + `${statistics.invalid_utf8_files} invalid UTF-8 files).`);
  }

  const sources = new Map<string, Awaited<ReturnType<typeof readSource>>>();
  const links: ObservedLink[] = [];
  for (const link of graph.edges) {
    const properties = link.properties;
    if (link.relation !== "imports") continue;

    const isStaticBinding = properties.resolution_mode === "import"
      && (properties.module_link_kind === "import" || properties.module_link_kind === "re-export")
      && !!properties.imported_name && properties.imported_name !== "*" && !!properties.specifier;
    const isDynamicImport = properties.kind === "dynamic-import";
    if (!isStaticBinding && !isDynamicImport) continue;

    const range = link.evidence.location.value;
    const digest = link.evidence.artifact.sha256;
    if (range?.kind !== "source-range" || !digest) throw new Error("REA did not provide source evidence.");
    const sourceKey = JSON.stringify([range.source, digest]);
    let document = sources.get(sourceKey);
    if (!document) {
      document = await readSource(root, range.source, digest);
      sources.set(sourceKey, document);
    }
    const evidence: SourceEvidence = {
      sha256: digest,
      byteStart: byteOffset(document.source, document.lineStarts, range.start),
      byteEnd: byteOffset(document.source, document.lineStarts, range.end),
    };
    if (evidence.byteEnd <= evidence.byteStart) throw new Error("REA returned an empty source range.");

    if (isDynamicImport) {
      const specifier = properties.specifier ?? null;
      if (specifier !== null && typeof specifier !== "string") {
        throw new Error("REA returned an invalid dynamic import specifier.");
      }
      links.push({
        kind: "dynamic-import",
        file: range.source,
        specifier,
        imported: null,
        exported: null,
        evidence,
      });
      continue;
    }
    if (typeof properties.imported_name !== "string" || typeof properties.specifier !== "string") {
      throw new Error("REA returned an incomplete static binding.");
    }
    links.push({
      kind: properties.module_link_kind === "re-export" ? "named-reexport" : "import",
      file: range.source,
      specifier: properties.specifier,
      imported: properties.imported_name,
      exported: properties.exported_name ?? null,
      evidence,
    });
  }
  return { provider, sourceEvidenceId: observation.evidence_id, links };
}

export interface ExtractionMetrics {
  calls: number;
  extractMs: number;
  rawBytes: number;
}

// One immutable extraction per case for the lifetime of a comparison.
export function createAnalyzer(evidenceDirectory?: string, readObservation?: (directory: string) => Promise<EvidenceFacts>) {
  const metrics: ExtractionMetrics = { calls: 0, extractMs: 0, rawBytes: 0 };
  const observations = new Map<string, Promise<EvidenceFacts>>();

  function observe(directory: string): Promise<EvidenceFacts> {
    const key = resolve(directory);
    let observation = observations.get(key);
    if (!observation) {
      observation = readObservation === undefined ? extract(key, metrics, evidenceDirectory) : readObservation(key);
      observations.set(key, observation);
    }
    return observation;
  }

  return {
    metrics,
    observe,
    async analyze(directory: string, policy: Policy): Promise<Analysis> {
      const { projectObservations } = await import("./project-observations.ts");
      return projectObservations(await observe(directory), policy);
    },
  };
}
