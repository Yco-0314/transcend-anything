import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureArtifact } from "../src/artifact-capture.ts";
import { observeNativeLanguages } from "../src/native-language.ts";
import { readNativeReferences } from "../src/native-references.ts";

test("Swift declaration tables link exact local descriptors and preserve generic conditions", { skip: process.platform !== "darwin" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "ta-swift-protocols-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "Model.swift"), `
public protocol Titled { var title: String { get } }
public protocol Charted {}
public enum Ink { public struct Dot: Titled, Equatable { public var title: String } }
public enum Paper { public struct Dot: Charted {} }
public struct Box<T> { public var item: T }
extension Box: Titled where T: Titled { public var title: String { item.title } }
public struct NoRole { public let value: Int }
`);
  execFileSync("xcrun", ["swiftc", "-O", "-emit-library", "-module-name", "Paint", "Model.swift", "-o", "Paint.dylib"], { cwd: dir });
  const path = join(dir, "Paint.dylib");
  execFileSync("xcrun", ["strip", "-x", path]);
  const bytes = readFileSync(path);
  const report = observeNativeLanguages(bytes);
  assert.deepEqual(report.swiftProtocols?.map(p => p.name).sort(), ["Charted", "Titled"]);
  assert.equal(report.status, "partial");
  assert.match(report.reason!, /indirect|external/i);
  assert.deepEqual(report.swiftConformances.map(c => [c.typeName, c.protocolName, c.conditionalRequirementCount]).sort(), [
    ["Box", "Titled", 1], ["Dot", "Charted", 0], ["Dot", "Titled", 0],
  ]);
  const ink = report.swiftConformances.find(c => c.typeName === "Dot" && c.protocolName === "Titled")!;
  const paper = report.swiftConformances.find(c => c.typeName === "Dot" && c.protocolName === "Charted")!;
  assert.notEqual(ink.typeDescriptorByteOffset, paper.typeDescriptorByteOffset);
  assert.ok(report.swiftTypes.find(t => t.descriptorByteOffset === ink.typeDescriptorByteOffset)?.members.some(m => m.name === "title"));
  const { runDirectory } = await captureArtifact(dir, "inspect-native-languages", path);
  rmSync(path);
  for (const c of report.swiftConformances) {
    const origin = "file:" + c.typeDescriptorByteOffset, target = "file:" + c.protocolDescriptorByteOffset;
    const rows = (await readNativeReferences(runDirectory, "from", origin)).references.filter(r => r.kind === "swift-conformance");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].to, target);
    assert.equal(Boolean(rows[0].conditional), c.conditionalRequirementCount > 0);
    assert.equal(rows[0].evidence.descriptorByteOffset, c.descriptorByteOffset);
    assert.deepEqual((await readNativeReferences(runDirectory, "to", target)).references.filter(r => r.kind === "swift-conformance" && r.from === origin), rows);
  }

  for (const [field, value] of [[0, 0x7ffffffc], [4, 0x7ffffffc], [12, 0x80000], [12, 0x200008]]) {
    const damaged = Buffer.from(bytes);
    damaged.writeUInt32LE(value, ink.descriptorByteOffset + field);
    const result = observeNativeLanguages(damaged);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.swiftConformances, report.swiftConformances.filter(c => c !== ink));
  }
  const damaged = Buffer.from(bytes);
  const protocol = report.swiftProtocols.find(c => c.name === "Charted")!;
  damaged.writeUInt32LE(0xffffffff, protocol.descriptorByteOffset + 16);
  const partial = observeNativeLanguages(damaged);
  assert.deepEqual(partial.swiftProtocols.map(p => p.name), ["Titled"]);
  assert.ok(!partial.swiftConformances.some(c => c.protocolName === "Charted"));

  const repeated = Buffer.from(bytes);
  repeated.writeInt32LE(ink.descriptorByteOffset - paper.recordByteOffset, paper.recordByteOffset);
  const duplicate = observeNativeLanguages(repeated);
  assert.match(duplicate.reason!, /repeated/i);
  assert.equal(duplicate.swiftConformances.filter(c => c.descriptorByteOffset === ink.descriptorByteOffset).length, 1);
});

test("an indirect Swift protocol needs a loader rebase to a local declaration", { skip: process.platform !== "darwin" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "ta-swift-indirect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "Roles.swift"), "public protocol Space { var area: Int { get } }");
  writeFileSync(join(dir, "Shapes.swift"), "public struct Square: Space, Equatable { public let area: Int }");
  const path = join(dir, "Shapes.dylib");
  execFileSync("xcrun", ["swiftc", "-O", "-emit-library", "-module-name", "Shapes", "Roles.swift", "Shapes.swift",
    "-Xlinker", "-fixup_chains", "-o", path], { cwd: dir });
  execFileSync("xcrun", ["strip", "-x", path]);
  const bytes = readFileSync(path);
  const report = observeNativeLanguages(bytes);
  assert.deepEqual(report.swiftConformances.map(r => [r.typeName, r.protocolName]), [["Square", "Space"]]);
  assert.equal(report.status, "partial"); // The Equatable conformance has an external bind.
  const [relation] = report.swiftConformances;
  const slot = relation.protocolIndirectSlotByteOffset!;
  assert.equal(bytes.readInt32LE(relation.descriptorByteOffset) & 3, 1);
  // This dylib has zero image base and the same file and VM offsets.
  const loader = execFileSync("xcrun", ["dyld_info", "-fixups", path], { encoding: "utf8" });
  const rebases = [...loader.matchAll(/(0x[\da-f]+)\s+rebase\s+(0x[\da-f]+)\s*$/gim)];
  assert.ok(rebases.some(([, address, target]) => Number(address) === slot && Number(target) === relation.protocolDescriptorByteOffset));
  const { runDirectory } = await captureArtifact(dir, "inspect-native-languages", path);
  rmSync(path);
  for (const [direction, endpoint] of [["from", relation.typeDescriptorByteOffset], ["to", relation.protocolDescriptorByteOffset]] as const) {
    const { references } = await readNativeReferences(runDirectory, direction, "file:" + endpoint);
    const rows = references.filter(r => r.kind === "swift-conformance");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].evidence.protocolIndirectSlotByteOffset, slot);
  }
  for (const kind of ["bind", "invalid-target", "reserved", "missing-inventory"]) {
    const damaged = Buffer.from(bytes);
    const raw = damaged.readBigUInt64LE(slot);
    if (kind === "bind") damaged.writeBigUInt64LE(raw | 1n << 63n, slot);
    if (kind === "invalid-target") damaged.writeBigUInt64LE((raw & ~0xfffffffffn) | BigInt(relation.typeDescriptorByteOffset), slot);
    if (kind === "reserved") damaged.writeBigUInt64LE(raw | 1n << 44n, slot);
    if (kind === "missing-inventory") {
      let command = 32;
      while (command < 32 + damaged.readUInt32LE(20) && damaged.readUInt32LE(command) !== 0x80000034) command += damaged.readUInt32LE(command + 4);
      assert.ok(command < 32 + damaged.readUInt32LE(20));
      damaged.writeUInt32LE(0x7777, command);
    }
    const result = observeNativeLanguages(damaged);
    assert.equal(result.status, "partial", kind);
    assert.deepEqual(result.swiftConformances, [], kind);
  }
});
