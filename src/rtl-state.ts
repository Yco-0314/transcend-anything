import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { readBounded, writeLocalArchive } from "./local-archive.ts";

const byteLimit = 256 * 1024;
const maxStates = 256;
const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const clockInputs = [0, 1, "reset"] as const;
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

type Transition = { next: number; output: 0 | 1 };
type Machine = { reset: number; states: [Transition, Transition][] };

function record(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
      || !keys.every((key) => Object.hasOwn(value, key))) throw new Error("Invalid RTL state " + label + ".");
  return value as Record<string, unknown>;
}

function parse(input: Buffer) {
  const { schemaVersion, resetState, states } = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input)),
    ["schemaVersion", "resetState", "states"], "packet");
  if (schemaVersion !== 1 || typeof resetState !== "string" || !Array.isArray(states)
      || !states.length || states.length > maxStates) throw new Error("Invalid RTL state version, reset state or state budget.");
  const indexes = new Map<string, number>();
  const declared = states.map((entry, index) => {
    const { id, transitions } = record(entry, ["id", "transitions"], "declaration");
    if (typeof id !== "string" || !identifier.test(id) || indexes.has(id)
        || !Array.isArray(transitions) || transitions.length !== 2) throw new Error("Invalid or repeated RTL state declaration.");
    indexes.set(id, index);
    return { id, transitions };
  });
  const reset = indexes.get(resetState);
  if (reset === undefined) throw new Error("RTL reset references an undefined state.");
  function transition(value: unknown): Transition {
    const { next: name, output } = record(value, ["next", "output"], "transition");
    if (typeof name !== "string" || !indexes.has(name)) throw new Error("RTL transition references an undefined state.");
    if (output !== 0 && output !== 1) throw new Error("RTL transition output must be 0 or 1.");
    return { next: indexes.get(name), output };
  }
  const machine: Machine = { reset, states: declared.map(({ transitions }) => [transition(transitions[0]), transition(transitions[1])]) };
  return { machine, names: declared.map(({ id }) => id) };
}

function reachable(machine: Machine) {
  const order = new Set([machine.reset]);
  for (const state of order) {
    for (const { next } of machine.states[state]) order.add(next);
  }
  return [...order];
}

function minimize(baseline: Machine, reachableStates: number[]) {
  let classes = new Array<number>(baseline.states.length).fill(0);
  let count = 1;
  while (true) {
    const signatures = new Map<string, number>();
    const nextClasses = classes.slice();
    for (const state of reachableStates) {
      const [zero, one] = baseline.states[state];
      const signature = JSON.stringify([classes[state], zero.output, one.output, classes[zero.next], classes[one.next]]);
      if (!signatures.has(signature)) signatures.set(signature, signatures.size);
      nextClasses[state] = signatures.get(signature);
    }
    classes = nextClasses;
    // Including the prior class makes every change a split, so a stable count means a stable partition.
    if (signatures.size === count) break;
    count = signatures.size;
  }
  const members = Array.from({ length: count }, () => [] as number[]);
  for (const state of reachableStates) members[classes[state]].push(state);
  const follow = (transition: Transition) => ({ next: classes[transition.next], output: transition.output });
  const machine: Machine = {
    reset: classes[baseline.reset],
    states: members.map(([first]) => [follow(baseline.states[first][0]), follow(baseline.states[first][1])]),
  };
  return { machine, members };
}

function step(machine: Machine, state: number, input: typeof clockInputs[number]): Transition {
  return input === "reset" ? { next: machine.reset, output: 0 } : machine.states[state][input];
}

function checkEquivalence(baseline: Machine, candidate: Machine) {
  const visited = new Set<number>();
  const pending: [number, number][] = [];
  function add(original: number, reduced: number) {
    const key = original * candidate.states.length + reduced;
    if (visited.has(key)) return;
    visited.add(key);
    pending.push([original, reduced]);
  }
  add(baseline.reset, candidate.reset);
  for (const [original, reduced] of pending) {
    for (const input of clockInputs) {
      const a = step(baseline, original, input);
      const b = step(candidate, reduced, input);
      if (a.output !== b.output) throw new Error("RTL state reduction failed its reachable-pair equivalence check.");
      add(a.next, b.next);
    }
  }
  return { reachablePairs: visited.size, checkedDataTransitions: visited.size * 2, checkedResetTransitions: visited.size };
}

function stateBits(machine: Machine) {
  return Math.max(1, Math.ceil(Math.log2(machine.states.length)));
}

function render(machine: Machine, module: "ta_baseline" | "ta_candidate") {
  const bits = stateBits(machine);
  const assign = (transition: Transition) =>
    `state <= ${bits}'d${transition.next}; data_out <= 1'b${transition.output};`;
  const reset = assign(step(machine, machine.reset, "reset"));
  return [
    "`default_nettype none",
    `module ${module}(input wire clk, input wire reset, input wire data_in, output reg data_out);`,
    `  reg [${bits - 1}:0] state;`,
    "  always @(posedge clk) begin",
    `    if (reset) begin ${reset} end`,
    "    else begin",
    "      case (state)",
    ...machine.states.flatMap(([zero, one], index) => [
      `        ${bits}'d${index}: begin`,
      `          if (data_in) begin ${assign(one)} end`,
      `          else begin ${assign(zero)} end`,
      "        end",
    ]),
    `        default: begin ${reset} end`,
    "      endcase",
    "    end",
    "  end",
    "endmodule",
    "`default_nettype wire",
    "",
  ].join("\n");
}

function assemble(input: Buffer) {
  const { machine: baseline, names } = parse(input);
  const active = reachable(baseline);
  const { machine: candidate, members } = minimize(baseline, active);
  const proof = checkEquivalence(baseline, candidate);
  const baselineHdl = render(baseline, "ta_baseline");
  const candidateHdl = render(candidate, "ta_candidate");
  const counts = (machine: Machine, reachableStates: number) =>
    ({ declaredStates: machine.states.length, reachableStates, stateBits: stateBits(machine) });
  const build = { schemaVersion: 1, method: "binary-mealy-rtl@1", inputSha256: sha256(input),
    baselineSha256: sha256(baselineHdl), candidateSha256: sha256(candidateHdl),
    baseline: counts(baseline, active.length), candidate: counts(candidate, reachable(candidate).length), proof,
    classes: members.map((group) => group.map((state) => names[state])),
  };
  const reduced = candidate.states.length < baseline.states.length;
  return { reduced, build, baselineHdl, candidateHdl };
}

export async function trialRtlState(workspace: string, path: string) {
  const input = await readBounded(path, byteLimit);
  const { reduced, build, baselineHdl, candidateHdl } = assemble(input);
  if (!reduced) return { status: "rejected" as const, reasons: ["no-state-reduction"], build };
  const runDirectory = await writeLocalArchive(workspace, "rtl-state", {
    "input.json": input, "build.json": json(build), "baseline.sv": baselineHdl, "candidate.sv": candidateHdl,
  });
  return { status: "ready" as const, runDirectory, build };
}

export async function replayRtlState(directory: string) {
  const runDirectory = await realpath(directory);
  const [input, manifest, baseline, candidate] = await Promise.all(
    ["input.json", "build.json", "baseline.sv", "candidate.sv"].map((file) =>
      readBounded(join(runDirectory, file), byteLimit)),
  );
  const result = assemble(input);
  if (!result.reduced || !manifest.equals(Buffer.from(json(result.build)))
      || !baseline.equals(Buffer.from(result.baselineHdl)) || !candidate.equals(Buffer.from(result.candidateHdl))) {
    throw new Error("Archived clocked RTL differs from its qualified state machine.");
  }
  return { status: "ready" as const, runDirectory, build: result.build };
}
