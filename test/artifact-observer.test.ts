import assert from "node:assert/strict";
import { test } from "node:test";

const { artifactProfiles, inspectArtifact } = await import("../src/artifact-observer.ts");

function elf() {
  const bytes = Buffer.alloc(320);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes);
  bytes.writeUInt16LE(1, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(64n, 40);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(3, 60);
  bytes.writeUInt16LE(1, 62);
  bytes.writeUInt32LE(1, 128);
  bytes.writeUInt32LE(3, 132);
  bytes.writeBigUInt64LE(256n, 152);
  bytes.writeBigUInt64LE(18n, 160);
  bytes.writeUInt32LE(7, 192);
  bytes.writeUInt32LE(1, 196);
  bytes.writeBigUInt64LE(2n, 200);
  bytes.writeBigUInt64LE(300n, 216);
  bytes.writeBigUInt64LE(4n, 224);
  bytes.write("\0names\0.readonly\0", 256, "ascii");
  return bytes;
}

test("ELF section names and ranges come from bounded headers", () => {
  const data = elf();
  const observation = inspectArtifact("inspect-native-sections", data);
  assert.equal(observation.status, "observed");
  assert.deepEqual(observation.sections[2], { index: 2, name: ".readonly", type: 1, flags: 2,
    address: "0x0", byteOffset: 300, sizeBytes: 4, fileBacked: true, validFileRange: true });
  const partial = inspectArtifact("inspect-native-sections", data.subarray(0, 302));
  assert.equal(partial.status, "partial");
  assert.equal(partial.sections[2].validFileRange, false);
  assert.equal(inspectArtifact("inspect-native-sections", Buffer.from("empty")).status, "unrecognized");
});

test("ELF supports extended numbering and NOBITS without reading payload", () => {
  const data = elf();
  data.writeUInt16LE(0, 60);
  data.writeUInt16LE(0xffff, 62);
  data.writeBigUInt64LE(3n, 64 + 32);
  data.writeUInt32LE(1, 64 + 40);
  data.writeUInt32LE(8, 196);
  data.writeBigUInt64LE(20_000n, 224);
  const observation = inspectArtifact("inspect-native-sections", data);
  assert.equal(observation.status, "observed");
  assert.equal(observation.sections[2].fileBacked, false);
});

test("ELF32 reads big-endian headers and rejects an overlapping section table", () => {
  const data = Buffer.alloc(92);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 1]).copy(data);
  data.writeUInt16BE(1, 16);
  data.writeUInt16BE(20, 18);
  data.writeUInt32BE(1, 20);
  data.writeUInt32BE(52, 32);
  data.writeUInt16BE(52, 40);
  data.writeUInt16BE(40, 46);
  data.writeUInt16BE(1, 48);
  assert.equal(inspectArtifact("inspect-native-sections", data).machine, 20);
  assert.equal(inspectArtifact("inspect-native-sections", data).status, "observed");
  data.writeUInt32BE(16, 32);
  assert.match(inspectArtifact("inspect-native-sections", data).reason, /table offset/i);
});

test("ELF hardening observes declared segment flags", () => {
  const data = Buffer.alloc(176);
  elf().subarray(0, 40).copy(data);
  data.writeUInt16LE(64, 52);
  data.writeBigUInt64LE(64n, 32);
  data.writeUInt16LE(56, 54);
  data.writeUInt16LE(2, 56);
  data.writeUInt32LE(0x6474e551, 64);
  data.writeUInt32LE(6, 68);
  data.writeUInt32LE(0x6474e552, 120);
  const observation = inspectArtifact("inspect-binary-hardening", data);
  assert.equal(observation.status, "observed");
  assert.equal(observation.gnuStackExecutable, false);
  assert.equal(observation.hasGnuRelroSegment, true);
  assert.equal(inspectArtifact("inspect-binary-hardening", data.subarray(0, 160)).status, "partial");
});

test("ELF notes expose a bounded GNU build identifier", () => {
  const data = elf();
  data.writeUInt32LE(7, 196);
  data.writeBigUInt64LE(20n, 224);
  data.writeUInt32LE(4, 300);
  data.writeUInt32LE(4, 304);
  data.writeUInt32LE(3, 308);
  data.write("GNU\0", 312, "ascii");
  data.writeUInt32BE(0x01234567, 316);
  assert.equal(inspectArtifact("inspect-elf-notes", data).notes[0].gnuBuildId, "01234567");
});

test("Wasm observes section frames and reports truncated LEB128", () => {
  const header = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const observed = inspectArtifact("inspect-wasm-artifact", Buffer.concat([header, Buffer.from([0, 3, 2, 0x78, 0x79])]));
  assert.equal(observed.status, "observed");
  assert.deepEqual(observed.sections, [{ id: 0, kind: "custom", name: "xy", byteOffset: 10, sizeBytes: 3 }]);
  assert.equal(inspectArtifact("inspect-wasm-artifact", Buffer.concat([header, Buffer.from([1, 0x80])])).status, "partial");
});

function apk(signingBlock = Buffer.alloc(0)) {
  const name = Buffer.from("AndroidManifest.xml");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + signingBlock.length, 16);
  return Buffer.concat([local, name, signingBlock, central, name, end]);
}

test("ZIP directory supplies APK inventory without extracting contents", () => {
  const data = apk();
  const inventory = inspectArtifact("inspect-android-package", data);
  assert.equal(inventory.status, "observed");
  assert.equal(inventory.hasAndroidManifest, true);
  assert.equal(inventory.entries[0].name, "AndroidManifest.xml");
  assert.equal(inspectArtifact("inspect-artifact", data.subarray(0, data.length - 1)).status, "partial");
});

test("APK signature structures do not imply authentication", () => {
  const block = Buffer.alloc(45);
  block.writeBigUInt64LE(37n);
  block.writeBigUInt64LE(5n, 8);
  block.writeUInt32LE(0x7109871a, 16);
  block.writeBigUInt64LE(37n, 21);
  block.write("APK Sig Block 42", 29, "ascii");
  const observation = inspectArtifact("inspect-apk-signature", apk(block));
  assert.equal(observation.status, "observed");
  assert.deepEqual(observation.signingBlock.schemeIds, ["0x7109871a"]);
  assert.equal(observation.signatureVerification, "not-performed");
});

test("HAR aggregates request metadata without retaining endpoints or secrets", () => {
  const json = JSON.stringify({ log: { version: "1.2", entries: [{
    request: { method: "GET", url: "https://example.test/?password=hidden", cookies: ["secret"] },
    response: { status: 204, headers: [{ name: "Authorization", value: "Bearer abc" }] }, time: 42,
  }] } });
  const observation = inspectArtifact("inspect-har", Buffer.from(json));
  assert.equal(observation.status, "observed");
  assert.deepEqual(observation.methods, { GET: 1 });
  assert.deepEqual(observation.statusCodes, { "204": 1 });
  assert.doesNotMatch(JSON.stringify(observation), /password|hidden|example\.test|secret|Bearer|Authorization/);
});

test("Intel HEX checks the checksum and counts declared data bytes", () => {
  const data = Buffer.from(":0400100001020304E2\n:00000001FF\n");
  assert.equal(inspectArtifact("inspect-firmware-artifact", data).status, "observed");
  assert.equal(inspectArtifact("inspect-firmware-artifact", data).payloadBytes, 4);
  assert.equal(inspectArtifact("inspect-firmware-artifact", Buffer.from(":0000000100")).status, "partial");
});

test("Intel HEX bounds the scan even when records are followed by blank lines", () => {
  const data = Buffer.from(":00000001FF\n" + "\n".repeat(65_536));
  const observation = inspectArtifact("inspect-firmware-artifact", data);
  assert.equal(observation.status, "partial");
  assert.match(observation.reason, /line limit/i);
  assert.equal(observation.eofSeen, true);
});

test("UF2 verifies observed block framing and reports a partial trailing block", () => {
  const data = Buffer.alloc(512);
  data.writeUInt32LE(0x0a324655);
  data.writeUInt32LE(0x9e5d5157, 4);
  data.writeUInt32LE(32, 16);
  data.writeUInt32LE(1, 24);
  data.writeUInt32LE(0x0ab16f30, 508);
  assert.equal(inspectArtifact("inspect-firmware-artifact", data).payloadBytes, 32);
  assert.equal(inspectArtifact("inspect-firmware-artifact", Buffer.concat([data, data.subarray(0, 10)])).status, "partial");
});

test("legacy uImage reports validated header and payload CRC32", () => {
  const header = Buffer.from("27051956ea5f9c8500000000000000040000000000000000b63cfbcd0502020064656d6f00000000000000000000000000000000000000000000000000000000", "hex");
  const observed = inspectArtifact("inspect-firmware-artifact", Buffer.concat([header, Buffer.from([1, 2, 3, 4])]));
  assert.equal(observed.format, "uimage");
  assert.equal(observed.name, "demo");
  assert.equal(observed.headerCrcMatches, true);
  assert.equal(observed.payloadCrcMatches, true);
});

test("managed PE observation requires a mapped CLI header and metadata signature", () => {
  const data = Buffer.alloc(512);
  data.write("MZ");
  data.writeUInt32LE(64, 60);
  data.write("PE\0\0", 64, "ascii");
  data.writeUInt16LE(0x14c, 68);
  data.writeUInt16LE(1, 70);
  data.writeUInt16LE(224, 84);
  data.writeUInt16LE(0x10b, 88);
  data.writeUInt32LE(16, 88 + 92);
  data.writeUInt32LE(0x2000, 88 + 96 + 14 * 8);
  data.writeUInt32LE(72, 88 + 96 + 14 * 8 + 4);
  data.write(".text", 312, "ascii");
  data.writeUInt32LE(0x2000, 324);
  data.writeUInt32LE(128, 328);
  data.writeUInt32LE(360, 332);
  data.writeUInt32LE(72, 360);
  data.writeUInt32LE(0x2050, 368);
  data.writeUInt32LE(16, 372);
  data.write("BSJB", 440, "ascii");
  const observation = inspectArtifact("inspect-managed-artifact", data);
  assert.equal(observation.format, "pe");
  assert.equal(observation.status, "observed");
  assert.equal(observation.managedMetadata.hasSignature, true);
  assert.equal(inspectArtifact("inspect-managed-artifact", data.subarray(0, 390)).status, "partial");
});

test("Electron identifies bounded fuse wire states by index", () => {
  const sentinel = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
  const wire = Buffer.concat([sentinel, Buffer.from([1, 3]), Buffer.from("01r")]);
  const observation = inspectArtifact("inspect-electron-fuses", wire);
  assert.equal(observation.status, "observed");
  assert.deepEqual(observation.wires[0].states, ["disabled", "enabled", "removed"]);
  assert.equal(inspectArtifact("inspect-electron-fuses", wire.subarray(0, wire.length - 1)).status, "partial");
});

function asar(files: Record<string, unknown>, payload: Buffer) {
  const json = Buffer.from(JSON.stringify({ files }));
  const stringStorage = 4 * Math.ceil(json.length / 4);
  const header = Buffer.alloc(16 + stringStorage);
  header.writeUInt32LE(4);
  header.writeUInt32LE(8 + stringStorage, 4);
  header.writeUInt32LE(4 + stringStorage, 8);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);
  return Buffer.concat([header, payload]);
}

test("ASAR inventories packed, unpacked and link entries from its index", () => {
  const data = asar({ docs: { files: { "readme.txt": { offset: "0", size: 4 } } },
    "outside.txt": { unpacked: true, size: 10 }, "link.txt": { link: "docs/readme.txt" } }, Buffer.from("demo"));
  const observation = inspectArtifact("inspect-electron-asar", data);
  assert.equal(observation.status, "observed");
  assert.deepEqual(observation.entries, [
    { path: "docs", kind: "directory" },
    { path: "docs/readme.txt", kind: "packed", sizeBytes: 4, validFileRange: true },
    { path: "outside.txt", kind: "unpacked", sizeBytes: 10 },
    { path: "link.txt", kind: "link" },
  ]);
  assert.equal(inspectArtifact("inspect-artifact", data).format, "asar");
  assert.equal(inspectArtifact("inspect-electron-asar", data.subarray(0, -1)).status, "partial");
});

test("ASAR reports oversized indexes and omits malformed entry paths", () => {
  const data = asar({ "bad/child.txt": { offset: "9", size: 4 }, "valid.txt": { offset: "256", size: 2 } }, Buffer.alloc(0));
  const observation = inspectArtifact("inspect-electron-asar", data);
  assert.equal(observation.status, "partial");
  assert.deepEqual(observation.entries, [{ path: "valid.txt", kind: "packed", sizeBytes: 2, validFileRange: false }]);
  data.writeUInt32LE(0xffffffff, 4);
  assert.equal(inspectArtifact("inspect-electron-asar", data).status, "partial");
});

test("profiles have unique IDs and dispatch a bounded observation", () => {
  const profiles = artifactProfiles();
  assert.equal(new Set(profiles.map(({ id }) => id)).size, profiles.length);
  for (const { id } of profiles) assert.equal(inspectArtifact(id, Buffer.alloc(0)).status, "unrecognized", id);
});
