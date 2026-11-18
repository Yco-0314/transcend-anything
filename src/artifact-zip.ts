import { hasBytes, hex, inventoryLimit, labelLimit, observed, partial, unrecognized, utf8Label } from "./artifact-format.ts";

const localHeader = 0x04034b50;
const directoryHeader = 0x02014b50;
const directoryEnd = 0x06054b50;
const apkMagic = Buffer.from("APK Sig Block 42", "ascii");
const dexName = /^classes(?:[2-9]|[1-9]\d+)?\.dex$/u;
const v1Signature = /^META-INF\/[^/]+\.(RSA|DSA|EC|SF)$/iu;

function findDirectoryEnd(bytes: Buffer): number {
  const lower = Math.max(bytes.length - 22 - 0xffff, 0);
  for (let at = bytes.length - 22; at >= lower; at--) {
    if (bytes.readUInt32LE(at) === directoryEnd && at + 22 + bytes.readUInt16LE(at + 20) === bytes.length) return at;
  }
  return -1;
}

function zipMarker(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  return [localHeader, directoryEnd, directoryHeader, 0x08074b50].includes(bytes.readUInt32LE(0));
}

// PKWARE APPNOTE, central directory and end of central directory.
// https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
export function observeZip(bytes: Buffer, capability: string) {
  const end = findDirectoryEnd(bytes);
  if (end === -1) {
    if (zipMarker(bytes)) return partial("zip", "ZIP end of central directory is unavailable.");
    return unrecognized("Expected a ZIP central directory.");
  }
  const disk = bytes.readUInt16LE(end + 4);
  const directoryDisk = bytes.readUInt16LE(end + 6);
  const diskEntries = bytes.readUInt16LE(end + 8);
  const entryCount = bytes.readUInt16LE(end + 10);
  const directoryBytes = bytes.readUInt32LE(end + 12);
  const directoryOffset = bytes.readUInt32LE(end + 16);
  if (disk !== 0 || directoryDisk !== 0 || diskEntries !== entryCount) return partial("zip", "Split ZIP archives are unsupported.");
  if (entryCount === 0xffff || directoryBytes === 0xffffffff || directoryOffset === 0xffffffff) {
    return partial("zip", "ZIP64 directory layout is unsupported.");
  }
  if (!hasBytes(end, directoryOffset, directoryBytes)) return partial("zip", "ZIP central directory extends past its end record.");

  const entries = [];
  const reasons = new Set<string>();
  const directoryLimit = directoryOffset + directoryBytes;
  let offset = directoryOffset;
  for (let index = 0; index < Math.min(entryCount, inventoryLimit); index++) {
    if (!hasBytes(directoryLimit, offset, 46) || bytes.readUInt32LE(offset) !== directoryHeader) {
      reasons.add("Invalid ZIP central directory entry.");
      break;
    }
    const flags = bytes.readUInt16LE(offset + 8);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const originalSize = bytes.readUInt32LE(offset + 24);
    const nameBytes = bytes.readUInt16LE(offset + 28);
    const extraBytes = bytes.readUInt16LE(offset + 30);
    const commentBytes = bytes.readUInt16LE(offset + 32);
    const diskStart = bytes.readUInt16LE(offset + 34);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const next = offset + 46 + nameBytes + extraBytes + commentBytes;
    if (next > directoryLimit) {
      reasons.add("Truncated ZIP central directory entry.");
      break;
    }
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameBytes);
    const utf8 = Boolean(flags & 0x800);
    const name = rawName.length === 0 || rawName.includes(0) || rawName.length > labelLimit || !utf8 && rawName.some((b) => b > 127)
      ? null : utf8Label(rawName);
    if (name === null) reasons.add("One or more ZIP entry names could not be decoded within the label limit.");
    const zip64 = compressedSize === 0xffffffff || originalSize === 0xffffffff || localOffset === 0xffffffff || diskStart === 0xffff;
    if (zip64) reasons.add("One or more entries use unsupported ZIP64 fields.");
    if (!zip64 && (diskStart !== 0 || !hasBytes(directoryOffset, localOffset, 30) || bytes.readUInt32LE(localOffset) !== localHeader)) {
      reasons.add("One or more entries lack a matching local header marker.");
    }
    entries.push({ name, sizeBytes: originalSize === 0xffffffff ? null : originalSize,
      compressedBytes: compressedSize === 0xffffffff ? null : compressedSize,
      method: bytes.readUInt16LE(offset + 10), encrypted: Boolean(flags & 1) });
    offset = next;
  }
  if (entryCount > inventoryLimit) reasons.add("ZIP entry limit reached.");
  if (entries.length === entryCount && offset !== directoryLimit && !isDirectorySignature(bytes, offset, directoryLimit)) {
    reasons.add("Unrecognized data at the end of the ZIP central directory.");
  }
  const metadata: Record<string, unknown> = { entryCount, entries };
  const format = capability === "inspect-artifact" ? "zip" : "apk";
  if (format === "apk") {
    const names = entries.flatMap((entry) => entry.name === null ? [] : [entry.name]);
    metadata.hasAndroidManifest = names.includes("AndroidManifest.xml");
    metadata.dexEntries = names.filter((name) => dexName.test(name));
    if (!metadata.hasAndroidManifest) reasons.add("No AndroidManifest.xml entry was observed.");
    if (capability === "inspect-apk-signature") {
      const signing = inspectSigningBlock(bytes, directoryOffset);
      metadata.signingBlock = signing.block;
      metadata.jarSignatureEntries = names.filter((name) => v1Signature.test(name));
      metadata.signatureVerification = "not-performed";
      if (signing.reason) reasons.add(signing.reason);
    }
  }
  return reasons.size ? partial(format, [...reasons].join(" "), metadata) : observed(format, metadata);
}

function isDirectorySignature(bytes: Buffer, offset: number, limit: number) {
  return hasBytes(limit, offset, 6) && bytes.readUInt32LE(offset) === 0x05054b50
    && offset + 6 + bytes.readUInt16LE(offset + 4) === limit;
}

// Android Open Source Project, APK signing block structure.
// https://source.android.com/docs/security/features/apksigning/v2#apk-signing-block
function inspectSigningBlock(bytes: Buffer, directoryOffset: number) {
  if (directoryOffset < 24 || !bytes.subarray(directoryOffset - 16, directoryOffset).equals(apkMagic)) {
    return { block: { present: false } };
  }
  const footer = directoryOffset - 24;
  const size = bytes.readBigUInt64LE(footer);
  const schemeIds = [];
  const block = { present: true, schemeIds };
  if (size < 24n || size > BigInt(directoryOffset - 8)) return { block, reason: "Invalid APK signing block size." };
  const start = directoryOffset - Number(size) - 8;
  if (bytes.readBigUInt64LE(start) !== size) return { block, reason: "APK signing block sizes disagree." };
  let at = start + 8;
  while (at < footer) {
    if (schemeIds.length === inventoryLimit) return { block, reason: "APK signing block entry limit reached." };
    if (!hasBytes(footer, at, 12)) return { block, reason: "Truncated APK signing block entry." };
    const pairSize = bytes.readBigUInt64LE(at);
    if (pairSize < 4n || pairSize > BigInt(footer - at - 8)) return { block, reason: "Invalid APK signing block entry size." };
    schemeIds.push(hex(bytes.readUInt32LE(at + 8)));
    at += 8 + Number(pairSize);
  }
  return { block };
}
