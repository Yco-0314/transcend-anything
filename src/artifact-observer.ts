import { isAsarCandidate, observeAsar } from "./artifact-asar.ts";
import { isElf, observeElf } from "./artifact-elf.ts";
import { detectFirmware, observeFirmware } from "./artifact-firmware.ts";
import { hasBytes, observed, partial, unrecognized } from "./artifact-format.ts";
import { observeJavaClass } from "./artifact-java-class.ts";
import { observeMachO } from "./artifact-macho.ts";
import { observeNativeLanguages } from "./native-language.ts";
import { isDosImage, observePe } from "./artifact-pe.ts";
import { observeSourceMap } from "./artifact-source-map.ts";
import { isSqliteCandidate, observeSqlite } from "./artifact-sqlite.ts";
import { isWasm, observeWasm, observeWasmInterface } from "./artifact-wasm.ts";
import { observeZip } from "./artifact-zip.ts";

const profiles = [
  { id: "inspect-artifact", family: "archive", input: "Local regular file with a recognized artifact format" },
  { id: "inspect-native-sections", family: "native", input: "Enrolled local ELF file" },
  { id: "inspect-elf-notes", family: "native", input: "Local ELF file" },
  { id: "inspect-elf-dependencies", family: "native", input: "Local ELF file" },
  { id: "inspect-elf-symbols", family: "native", input: "Local ELF file with symbol and relocation sections" },
  { id: "inspect-elf-unwind-ranges", family: "native", input: "Local ELF file with a bounded .eh_frame section" },
  { id: "inspect-linux-module", family: "native", input: "Local Linux module ELF, raw or compressed with gzip, XZ (requires xz), or Zstandard" },
  { id: "inspect-pe-imports", family: "native", input: "Local PE image" },
  { id: "inspect-macho", family: "native", input: "Local thin or universal Mach-O image" },
  { id: "inspect-native-languages", family: "native", input: "Local thin little-endian 64-bit Mach-O with Swift reflection records, Objective-C metadata or method symbols" },
  { id: "inspect-binary-hardening", family: "native", input: "Local ELF or PE file" },
  { id: "inspect-wasm-artifact", family: "wasm", input: "Local Wasm core module" },
  { id: "inspect-wasm-interface", family: "wasm", input: "Local Wasm core module" },
  { id: "inspect-managed-artifact", family: "managed", input: "Local PE image with CLI metadata" },
  { id: "inspect-android-package", family: "android", input: "Local APK file with a ZIP directory" },
  { id: "inspect-apk-signature", family: "android", input: "Local APK file with signing metadata" },
  { id: "inspect-firmware-artifact", family: "firmware", input: "Local Intel HEX, UF2 or legacy U-Boot uImage" },
  { id: "inspect-har", family: "network", input: "Local HAR JSON capture" },
  { id: "inspect-source-map", family: "javascript", input: "Local standalone Source Map V3 JSON file" },
  { id: "inspect-java-class", family: "java", input: "Local JVM class file" },
  { id: "inspect-sqlite-metadata", family: "database", input: "Local SQLite main database file" },
  { id: "inspect-electron-asar", family: "electron", input: "Local Electron ASAR file" },
  { id: "inspect-electron-fuses", family: "electron", input: "Local Electron executable file" },
];

export function artifactProfiles() {
  return profiles.map((profile) => ({ ...profile, requirements: [] }));
}

export function inspectArtifact(capability: string, bytes: Buffer): Record<string, unknown> {
  switch (capability) {
    case "inspect-native-sections":
    case "inspect-elf-notes":
    case "inspect-linux-module":
    case "inspect-elf-dependencies":
    case "inspect-elf-symbols":
    case "inspect-elf-unwind-ranges": return observeElf(bytes, capability);
    case "inspect-pe-imports": return observePe(bytes, capability);
    case "inspect-macho": return observeMachO(bytes);
    case "inspect-native-languages": return observeNativeLanguages(bytes);
    case "inspect-binary-hardening": {
      if (isElf(bytes)) return observeElf(bytes, capability);
      if (isDosImage(bytes)) return observePe(bytes, capability);
      return unrecognized("Expected an ELF or PE image.");
    }
    case "inspect-wasm-artifact": return observeWasm(bytes);
    case "inspect-wasm-interface": return observeWasmInterface(bytes);
    case "inspect-managed-artifact": return observePe(bytes, capability);
    case "inspect-android-package":
    case "inspect-apk-signature": return observeZip(bytes, capability);
    case "inspect-firmware-artifact": return observeFirmware(bytes);
    case "inspect-har": return observeHar(bytes);
    case "inspect-source-map": return observeSourceMap(bytes);
    case "inspect-java-class": return observeJavaClass(bytes);
    case "inspect-sqlite-metadata": return observeSqlite(bytes);
    case "inspect-electron-asar": return observeAsar(bytes);
    case "inspect-electron-fuses": return observeElectronFuses(bytes);
    case "inspect-artifact": {
      if (isElf(bytes)) return observeElf(bytes, capability);
      if (isDosImage(bytes)) return observePe(bytes, capability);
      if (isWasm(bytes)) return observeWasm(bytes);
      if (isSqliteCandidate(bytes)) return observeSqlite(bytes);
      const firmware = detectFirmware(bytes);
      if (firmware !== null) return observeFirmware(bytes, firmware);
      const archive = observeZip(bytes, capability);
      if (archive.status !== "unrecognized") return archive;
      if (isAsarCandidate(bytes)) {
        const asar = observeAsar(bytes);
        if ("entries" in asar) return asar;
      }
      return unrecognized("No ELF, PE, Wasm, SQLite, ZIP, ASAR or supported firmware framing was recognized.");
    }
    default: throw new Error("Unsupported artifact capability.");
  }
}

const harMethods = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH"]);
const harEntryLimit = 20_000;
const harByteLimit = 8 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// HAR 1.2 draft, entry, request and response layout.
// https://webperfwg.org/specs/HAR/Overview.html
function observeHar(bytes: Buffer) {
  if (bytes.length > harByteLimit) return partial("har", "HAR byte limit reached before decoding.");
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return unrecognized("Expected a UTF-8 JSON HAR object.");
  }
  const log = object(object(document)?.log);
  if (!log) return unrecognized("Expected a HAR log object.");
  if (!Array.isArray(log.entries)) return partial("har", "HAR log entries are unavailable.");
  const methods: Record<string, number> = {};
  const statusCodes: Record<string, number> = {};
  const entryCount = log.entries.length;
  const inspectedEntries = Math.min(entryCount, harEntryLimit);
  let malformedEntries = 0;
  for (let i = 0; i < inspectedEntries; i++) {
    const entry = object(log.entries[i]);
    const request = object(entry?.request);
    const response = object(entry?.response);
    const method = request?.method;
    const status = response?.status;
    const validMethod = typeof method === "string" && method.length > 0;
    const validStatus = typeof status === "number" && Number.isInteger(status) && (status === 0 || status >= 100 && status <= 599);
    if (validMethod) {
      const bucket = harMethods.has(method) ? method : "OTHER";
      methods[bucket] = (methods[bucket] ?? 0) + 1;
    }
    if (validStatus) statusCodes[status] = (statusCodes[status] ?? 0) + 1;
    if (!validMethod || !validStatus) malformedEntries++;
  }
  const version = typeof log.version === "string" && /^\d{1,2}\.\d{1,2}$/u.test(log.version) ? log.version : null;
  const fields = { version, entryCount, inspectedEntries, malformedEntries, methods, statusCodes };
  if (inspectedEntries < entryCount) return partial("har", "HAR entry limit reached.", fields);
  if (malformedEntries > 0) return partial("har", "Some HAR entries lack request or response metadata.", fields);
  return observed("har", fields);
}

const fuseSentinel = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
const fuseStates = new Map([[0x30, "disabled"], [0x31, "enabled"], [0x72, "removed"]]);
const fuseWireLimit = 16;

// Electron's published wire layout, including its sentinels and state bytes.
// https://www.electronjs.org/docs/latest/tutorial/fuses#the-hard-way
function observeElectronFuses(bytes: Buffer) {
  const wires = [];
  const fields = { scope: "fuse-wire framing", wires };
  const reasons = new Set<string>();
  let offset = 0;
  while ((offset = bytes.indexOf(fuseSentinel, offset)) !== -1) {
    if (wires.length >= fuseWireLimit) return partial("electron-fuses", "Electron fuse wire limit reached.", fields);
    const header = offset + fuseSentinel.length;
    if (!hasBytes(bytes.length, header, 2)) return partial("electron-fuses", "Truncated Electron fuse wire header.", fields);
    const version = bytes[header];
    const count = bytes[header + 1];
    if (!hasBytes(bytes.length, header + 2, count)) return partial("electron-fuses", "Truncated Electron fuse wire.", fields);
    const states = [...bytes.subarray(header + 2, header + 2 + count)].map((byte) => fuseStates.get(byte) ?? "unknown");
    if (version !== 1 || states.includes("unknown") || count === 0) reasons.add("Unknown Electron fuse version or state.");
    wires.push({ version, states });
    offset = header + 2 + count;
  }
  if (!wires.length) return unrecognized("No Electron fuse wire sentinel was observed.");
  return reasons.size ? partial("electron-fuses", [...reasons].join(" "), fields) : observed("electron-fuses", fields);
}
