import { compileInt8Network } from "./int8-network.ts";
import { compareNetworkProfiles, networkProbeBudget, networkProbes } from "./int8-network-profiles.ts";
import type { RequantizationMode } from "./int8-requantization.ts";

const modes: RequantizationMode[] = ["single-rounding", "double-rounding"];
const workLimit = networkProbeBudget;
type Program = ReturnType<typeof compileInt8Network>;
type LayerEvidence = { layer: number; origin: "explicit" | "observed" | "unresolved"; specified: RequantizationMode | null; compatible: RequantizationMode[]; assessments: ReturnType<typeof assessment>[] };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an int8 network JSON object.");
  return value as Record<string, unknown>;
}

function assessment(p: Program, defaultMode: RequantizationMode | null) {
  return { defaultMode, layerModes: p.report.layers.map(l => l.rounding), verification: p.report.verification };
}

function distinguish(single: Program, double: Program) {
  let tested = 0;
  const width = single.report.shape.inputFeatures;
  const cap = Math.floor(workLimit / (2 * single.report.coefficientsPerVector));
  for (const input of networkProbes(width)) {
    if (tested === cap) break;
    const a = single.evaluate(input), b = double.evaluate(input);
    tested++;
    if (a.some((x, i) => x !== b[i])) {
      return { tested, exhaustive: width === 1 && tested === 256, witness: { input, single: a, double: b } };
    }
  }
  return { tested, exhaustive: width === 1 && tested === 256, witness: null };
}

function layerEvidence(packet: Record<string, unknown>, entries: unknown, seed: Program) {
  const layers = (packet.layers as Record<string, unknown>[]).slice();
  if (!Array.isArray(entries) || entries.length !== layers.length) {
    throw new Error("layerExamples must have one entry per layer, with null for unobserved layers.");
  }
  const evidence: LayerEvidence[] = [];
  let work = 0;
  for (const [i, value] of entries.entries()) {
    if (value === null) continue;
    const item = object(value);
    if (Object.keys(item).length !== 2 || !Array.isArray(item.inputs) || !Array.isArray(item.expected)) {
      throw new Error("Each layerExamples entry requires inputs and expected.");
    }
    work += seed.report.layers[i].coefficients * item.inputs.length;
    if (work > workLimit) throw new Error("Network layer observation work limit exceeded.");
    const { rounding: override, ...layer } = layers[i];
    const specified = override as RequantizationMode | undefined;
    const compatible: RequantizationMode[] = [];
    const assessments = [];
    for (const mode of modes) {
      const p = compileInt8Network({ ...packet, rounding: mode, layers: [layer], ...item });
      assessments.push(assessment(p, mode));
      if (p.report.status === "passed") compatible.push(mode);
    }
    const origin = specified ? "explicit" : compatible.length === 1 ? "observed" : "unresolved";
    evidence.push({ layer: i, origin, specified: specified ?? null, compatible, assessments });
    if (!specified && compatible.length === 1) layers[i] = { ...layer, rounding: compatible[0] };
  }
  return { layers, evidence };
}

export function resolveInt8Network(raw: unknown) {
  const { layerExamples, inferenceScope, ...packet } = object(raw);
  const requested = packet.rounding;
  if (layerExamples !== undefined && requested !== "infer") throw new Error("layerExamples requires inferred network rounding.");
  const inferred = requested === "infer";
  const scope = inferenceScope ?? "per-layer";
  if (inferenceScope !== undefined && (!inferred || (inferenceScope !== "per-layer" && inferenceScope !== "uniform-default"))) {
    throw new Error("inferenceScope requires infer rounding and a supported profile family.");
  }
  const first = compileInt8Network(inferred ? { ...packet, rounding: modes[0] } : packet);
  let program: Program | null = null;
  let selected: RequantizationMode | null = null;
  let basis = "explicit";
  let status: "passed" | "failed" | "ambiguous" = "failed";
  let profileSearch: ReturnType<typeof compareNetworkProfiles>["report"] | null = null;
  let probe: ReturnType<typeof distinguish> | ReturnType<typeof compareNetworkProfiles>["probe"] | null = null;
  let evidence: LayerEvidence[] = [];
  let untestedMixedProfiles = false;
  const assessments: ReturnType<typeof assessment>[] = [];

  if (!inferred) {
    assessments.push(assessment(first, requested as RequantizationMode));
    if (first.report.status === "passed") {
      selected = requested as RequantizationMode;
      program = first;
    }
  } else {
    let layers = packet.layers as Record<string, unknown>[];
    if (layerExamples !== undefined) {
      const local = layerEvidence(packet, layerExamples, first);
      evidence = local.evidence;
      layers = local.layers;
    }
    untestedMixedProfiles = layers.filter(l => l.rounding === undefined).length > 1;
    if (evidence.some(e => e.compatible.length === 0)) {
      basis = "inconsistent-layer-observations";
    } else if (evidence.some(e => e.specified && !e.compatible.includes(e.specified))) {
      basis = "layer-override-mismatch";
    } else if (untestedMixedProfiles && scope === "per-layer") {
      const compared = compareNetworkProfiles(first, layers, packet.inputs as number[][], packet.expected as number[][]);
      profileSearch = compared.report;
      untestedMixedProfiles = profileSearch.tested !== profileSearch.total;
      status = compared.status;
      basis = compared.basis;
      probe = compared.probe;
      if (compared.chosen) {
        const chosen = compared.chosen;
        const fixed = layers.map((l, i) => ({ ...l, rounding: chosen[i] }));
        program = compileInt8Network({ ...packet, layers: fixed, rounding: modes[0] });
        if (program.report.status !== "passed") throw new Error("Selected network profile failed independent reconstruction.");
        assessments.push(assessment(program, null));
      }
    } else {
      const single = layerExamples === undefined ? first : compileInt8Network({ ...packet, layers, rounding: modes[0] });
      const pinned = layers.every(l => l.rounding !== undefined);
      const double = pinned ? single : compileInt8Network({ ...packet, layers, rounding: modes[1] });
      assessments.push(assessment(single, pinned ? null : modes[0]));
      if (!pinned) assessments.push(assessment(double, modes[1]));
      if (pinned && single.report.status === "passed") {
        basis = evidence.some(e => e.origin === "observed") ? "layer-observations" : "explicit-layers";
        program = single;
      } else if (single.report.status !== double.report.status) {
        const useSingle = single.report.status === "passed";
        selected = useSingle ? modes[0] : modes[1];
        program = useSingle ? single : double;
        basis = "matching-reference";
      } else if (single.report.status === "failed") {
        basis = untestedMixedProfiles ? "needs-layer-observations" : "inconsistent-reference";
        if (untestedMixedProfiles) status = "ambiguous";
      } else {
        probe = distinguish(single, double);
        if (probe.exhaustive && probe.witness === null) {
          basis = "equivalent-on-scalar-domain";
          selected = modes[0];
          program = single;
        } else {
          basis = "more-evidence-needed";
          status = "ambiguous";
        }
      }
    }
  }
  if (program) status = "passed";
  return { program, report: { schemaVersion: 1, status, rounding: { requested, scope: inferred ? scope : null, selected, basis, probe, untestedMixedProfiles, profileSearch, layerEvidence: evidence },
    assessments, network: program?.report ?? null } };
}
