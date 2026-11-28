import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { hex } from "./artifact-format.ts";
import { codeReferences, type NativeReference } from "./native-code-xrefs.ts";
import { nativeCodeLayout, type CodeLayout, type CodeSection, type CodeStart } from "./native-code-layout.ts";

export type NativeInstruction = { address: string; byteOffset: number; sizeBytes: number; bytes: string; mnemonic: string; operands: string };
export type NativeFunction = { name: string; address: string; section: string; boundary: CodeStart["boundary"] | "unattributed";
  instructions: NativeInstruction[] };
export type NativeCall = { caller: string; callerAddress: string; site: string; byteOffset: number;
  targetAddress: string | null; callee: string | null; kind: "direct" | "indirect" };
export type NativeCodeReport = { format: CodeLayout["format"]; architecture: CodeLayout["architecture"]; sha256: string;
  status: "observed" | "partial" | "unrecognized"; functions: NativeFunction[]; calls: NativeCall[]; recursiveGroups: string[][];
  references: NativeReference[]; unattributed: NativeFunction[]; decoderVersion: string | null; limitations: string[]; scope: string };

const maxInstructions = 50_000;
const maxFunctions = 8_192;
const scope = "Byte-checked static instructions and explicit call sites within recovered function boundaries. Indirect targets, optimized tail calls and unobserved runtime paths are outside this graph. References cover decoded relative branches, PC-relative address or memory operands and bounded integer register address calculations. A reference with via assumes execution from the cited address producer through the intervening sites. Unknown instructions and control changes end propagation.";

// https://llvm.org/docs/CommandGuide/llvm-objdump.html
// Only decoder flags are supplied. The target is the exact in-memory snapshot on stdin.
function runDecoder(args: string[], input: Buffer, signal?: AbortSignal) {
  const darwin = process.platform === "darwin";
  return new Promise<string>((resolve, reject) => {
    const child = execFile(darwin ? "/usr/bin/xcrun" : "llvm-objdump",
      [...(darwin ? ["llvm-objdump"] : []), ...args], {
        encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, signal,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C" },
      }, (error, stdout, stderr) => {
        if (error) reject(error);
        else if (stderr.trim()) reject(new Error("decoder warnings"));
        else resolve(stdout);
      });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
    });
    child.stdin.end(input);
  });
}

function parseInstructions(layout: CodeLayout, source: Buffer, output: string): NativeFunction[] {
  const functions: NativeFunction[] = [];
  const sections = new Map(layout.sections.map(s => [s.name, s]));
  const issues = layout.issues;
  const seen = new Set<string>();
  let section: CodeSection | undefined, fn: NativeFunction | undefined, end: bigint | undefined;
  let label: { address: string; name: string } | undefined;
  let count = 0;
  let nextAddress: bigint | undefined;
  // The decoder emits AArch64 words or byte columns. Convert to file order and compare
  // against the independent object section map before assigning any instruction.
  for (const line of output.split("\n")) {
    const sectionLine = /^Disassembly of section (.+):$/.exec(line);
    if (sectionLine) {
      section = sections.get(sectionLine[1]);
      if (!section) issues.add("Decoder emitted a section outside the validated executable map.");
      fn = undefined; end = undefined; label = undefined; nextAddress = undefined;
      continue;
    }
    if (!section || !line.trim()) continue;
    const labelLine = /^([0-9a-fA-F]+) <(.+)>:$/.exec(line.trim());
    if (labelLine) {
      label = { address: hex(BigInt("0x" + labelLine[1])), name: labelLine[2].slice(0, 1024) };
      continue;
    }
    const lineParts = /^\s*([\da-f]+):\s+((?:[\da-f]{2} )*[\da-f]{2}|[\da-f]{8})[ \t]+(\S+)(?:\s+(.*))?$/i.exec(line);
    if (!lineParts) {
      issues.add("Some disassembler output could not be attributed to instructions.");
      fn = undefined; end = undefined;
      continue;
    }
    const address = BigInt("0x" + lineParts[1]), addressString = hex(address);
    const raw = Buffer.from(lineParts[2].replaceAll(" ", ""), "hex");
    if (layout.architecture === "arm64" && lineParts[2].length === 8) raw.reverse();
    const relative = address - section.address;
    const byteOffset = section.byteOffset + Number(relative);
    if (relative < 0n || relative + BigInt(raw.length) > BigInt(section.size) || seen.has(addressString) ||
        !source.subarray(byteOffset, byteOffset + raw.length).equals(raw)) {
      issues.add("A disassembled instruction disagrees with its byte range.");
      fn = undefined; end = undefined;
      continue;
    }
    if (count >= maxInstructions) { issues.add("Instruction inventory limit reached."); break; }
    if (nextAddress !== undefined && nextAddress !== address) {
      issues.add("The instruction listing contains a gap.");
      fn = undefined; end = undefined;
    }
    nextAddress = address + BigInt(raw.length);
    const start = section.starts.get(addressString);
    if (start || !fn || (end !== undefined && nextAddress > end)) {
      if (functions.length >= maxFunctions) { issues.add("Function inventory limit reached."); break; }
      const labelName = label?.address === addressString && label.name !== section.name && !section.name.endsWith("," + label.name)
        ? label.name : undefined;
      fn = { address: addressString, name: start?.name ?? labelName ?? addressString, section: section.name,
        boundary: start?.boundary ?? "unattributed", instructions: [] };
      if (!start) issues.add("Some instructions lack a verified function boundary.");
      end = start?.end;
      functions.push(fn);
    }
    const unknown = lineParts[3] === "<unknown>" || lineParts[3].startsWith(".");
    seen.add(addressString);
    count++;
    fn.instructions.push({ address: addressString, byteOffset, sizeBytes: raw.length, bytes: raw.toString("hex"),
      mnemonic: lineParts[3], operands: lineParts[4]?.trim() ?? "" });
    if (unknown) {
      issues.add("Some code bytes have no recognized instruction.");
      fn = undefined; end = undefined;
    }
  }
  return functions;
}

function getCalls(functions: NativeFunction[]): NativeCall[] {
  const calls: NativeCall[] = [];
  const known = new Map(functions.map(f => [f.address, f.name]));
  for (const fn of functions) {
    for (const i of fn.instructions) {
      if (!/^(?:callq?|bl|blr|blra[ab]z?)$/.test(i.mnemonic)) continue;
      const literal = /^(0x[\da-f]+)(?:\s|$)/i.exec(i.operands);
      const targetAddress = literal ? hex(BigInt(literal[1])) : null;
      calls.push({ caller: fn.name, callerAddress: fn.address, site: i.address, byteOffset: i.byteOffset,
        targetAddress, callee: known.get(targetAddress) ?? null, kind: targetAddress === null ? "indirect" : "direct" });
    }
  }
  return calls;
}

// Iterative Kosaraju: a long acyclic call chain must not exhaust the JavaScript stack.
function recursiveGroups(functions: NativeFunction[], calls: NativeCall[]) {
  const index = new Map(functions.map((f,i) => [f.address, i]));
  const edges = functions.map(() => [] as number[]), incoming = functions.map(() => [] as number[]);
  for (const call of calls) {
    if (call.callee === null) continue;
    const a = index.get(call.callerAddress)!, b = index.get(call.targetAddress)!;
    edges[a].push(b);
    incoming[b].push(a);
  }
  const order: number[] = [], visited = new Set<number>();
  for (let i = 0; i < edges.length; i++) {
    if (visited.has(i)) continue;
    const stack = [{ node: i, next: 0 }];
    visited.add(i);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.next === edges[frame.node].length) { order.push(frame.node); stack.pop(); continue; }
      const next = edges[frame.node][frame.next++];
      if (!visited.has(next)) { visited.add(next); stack.push({ node: next, next: 0 }); }
    }
  }
  const groups: string[][] = [];
  visited.clear();
  for (const i of order.reverse()) {
    if (visited.has(i)) continue;
    const group: number[] = [], stack = [i];
    visited.add(i);
    while (stack.length) {
      const node = stack.pop()!;
      group.push(node);
      for (const predecessor of incoming[node]) {
        if (!visited.has(predecessor)) { visited.add(predecessor); stack.push(predecessor); }
      }
    }
    if (group.length > 1 || edges[i].includes(i)) groups.push(group.map(n => functions[n].name).sort());
  }
  return groups;
}

export async function analyzeNativeCode(bytes: Buffer, signal?: AbortSignal): Promise<NativeCodeReport> {
  signal?.throwIfAborted();
  const layout = nativeCodeLayout(bytes);
  const report: NativeCodeReport = { format: layout.format, architecture: layout.architecture, sha256: createHash("sha256").update(bytes).digest("hex"),
    status: "partial", functions: [], calls: [], recursiveGroups: [], references: [], unattributed: [], decoderVersion: null, limitations: [], scope };
  if (layout.format === "unknown") return { ...report, status: "unrecognized", limitations: ["Expected a linked ELF or thin Mach-O image."] };
  if (!layout.sections.length && !layout.issues.size) layout.issues.add("No mapped executable section.");
  if (layout.sections.length) {
    let output: string | undefined;
    try {
      const version = (await runDecoder(["--version"], Buffer.alloc(0), signal)).trim().split("\n")[0].trim();
      if (!/LLVM version/i.test(version)) throw new Error("Unrecognized LLVM version.");
      report.decoderVersion = version.slice(0, 256);
      output = await runDecoder(["--disassemble", "-"], bytes, signal);
    }
    catch {
      signal?.throwIfAborted();
      layout.issues.add("System LLVM objdump unavailable, reported warnings, failed or exceeded its decoding budget.");
    }
    if (output !== undefined) {
      const regions = parseInstructions(layout, bytes, output);
      report.functions = regions.filter(region => region.boundary !== "unattributed");
      report.unattributed = regions.filter(region => region.boundary === "unattributed");
      if (!regions.length) layout.issues.add("No byte-verified instructions were recovered.");
      report.calls = getCalls(report.functions);
      report.references = codeReferences(report.functions, layout.architecture);
      report.recursiveGroups = recursiveGroups(report.functions, report.calls);
    }
  }
  report.limitations = [...layout.issues];
  report.status = report.limitations.length ? "partial" : "observed";
  return report;
}
