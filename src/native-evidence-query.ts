import { readArtifactCapture } from "./artifact-capture.ts";
import type { NativeCodeReport } from "./native-code.ts";

type Procedure = { name: string; address: string };
type CallSite = {
  caller: string; callerAddress: string; site: string; byteOffset: number;
  kind: string; targetAddress: string | null; callee: string | null;
};
type CallObservation = { status: string; functions: Procedure[]; calls: CallSite[] };
const addressPattern = /^0x[0-9a-f]{1,16}$/iu;

function entryAddress(value: string) {
  if (!addressPattern.test(value)) throw new Error("Use a hexadecimal function entry address for the root.");
  return "0x" + BigInt(value).toString(16);
}

export function queryNativeCalls(observation: CallObservation, root: string, direction: string, depth: number, maxSites = 50_000) {
  if (direction !== "callers" && direction !== "callees") throw new Error("Choose callers or callees.");
  if (!Number.isInteger(depth) || depth < 0 || depth > 32) throw new Error("Depth must be an integer from 0 through 32.");
  if (!Number.isInteger(maxSites) || maxSites < 0 || maxSites > 50_000) throw new Error("Site budget must be an integer from 0 through 50000.");
  const address = entryAddress(root);
  const procedures = new Map(observation.functions.map(({ name, address }) => [address, { name, address }]));
  const start = procedures.get(address);
  if (!start) throw new Error("The root function entry was not identified in this capture.");

  const adjacent = new Map<string, CallSite[]>();
  let unknownTargetSitesInCapture = 0;
  for (const call of observation.calls) {
    if (call.targetAddress === null) unknownTargetSitesInCapture++;
    const key = direction === "callees" ? call.callerAddress : call.callee !== null ? call.targetAddress : null;
    if (key === null) continue;
    const group = adjacent.get(key);
    if (group) group.push(call);
    else adjacent.set(key, [call]);
  }

  const nodes = [{ ...start, depth: 0 }];
  const visited = new Set([address]);
  const edges: CallSite[] = [];
  const depthLimitedAt: string[] = [];
  let firstSiteOverBudget: { functionAddress: string; site: string } | null = null;
  walk: for (let position = 0; position < nodes.length; position++) {
    const node = nodes[position];
    const sites = adjacent.get(node.address) ?? [];
    if (node.depth === depth) {
      if (sites.length) depthLimitedAt.push(node.address);
      continue;
    }
    for (const call of sites) {
      if (edges.length === maxSites) {
        firstSiteOverBudget = { functionAddress: node.address, site: call.site };
        break walk;
      }
      edges.push(call);
      const nextAddress = direction === "callers" ? call.callerAddress : call.callee !== null ? call.targetAddress : null;
      const next = nextAddress && procedures.get(nextAddress);
      if (!next || visited.has(next.address)) continue;
      visited.add(next.address);
      nodes.push({ ...next, depth: node.depth + 1 });
    }
  }
  return { direction, root: address, depth, captureStatus: observation.status, nodes, edges,
    maxSites, firstSiteOverBudget, depthLimitedAt, unknownTargetSitesInCapture };
}

async function nativeEvidence(directory: string) {
  const { capture, evidence } = await readArtifactCapture(directory);
  if (capture.capability !== "inspect-native-code") throw new Error("Choose an inspect-native-code capture.");
  const observation = evidence.observation as NativeCodeReport;
  if (!observation || !Array.isArray(observation.functions) || !Array.isArray(observation.calls)) {
    throw new Error("The capture contains no function and call inventory.");
  }
  return { evidenceId: capture.evidenceId, observation };
}

export async function readNativeCallGraph(directory: string, root: string, direction: string, depth: number, maxSites?: number) {
  const { evidenceId, observation } = await nativeEvidence(directory);
  return { evidenceId, ...queryNativeCalls(observation, root, direction, depth, maxSites) };
}

export async function readIntegerBehavior(directory: string, root: string) {
  const { evidenceId, observation } = await nativeEvidence(directory);
  if (observation.architecture !== "arm64") throw new Error("Integer behavior requires an arm64 capture.");
  const address = entryAddress(root);
  const fn = observation.functions.find(f => f.address === address);
  if (!fn || fn.instructions[0]?.address !== address) throw new Error("The function entry was not recovered in this capture.");
  const { recoverIntegerBehavior } = await import("./native-integer-behavior.ts");
  return { evidenceId, address, name: fn.name, boundary: fn.boundary, captureStatus: observation.status,
    behavior: recoverIntegerBehavior(fn.instructions) };
}
