import { crc32 } from "node:zlib";
import { hasBytes, hex, observed, partial, unrecognized, utf8Label } from "./artifact-format.ts";

const recordLimit = 65_536;
const uf2BlockBytes = 512;
const uf2Start = 0x0a324655;
const uimageMagic = 0x27051956;

export function detectFirmware(bytes: Buffer) {
  if (bytes[0] === 0x3a) return "intel-hex";
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === uf2Start) return "uf2";
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === uimageMagic) return "uimage";
  return null;
}

export function observeFirmware(bytes: Buffer, format = detectFirmware(bytes)) {
  if (format === "intel-hex") return observeIntelHex(bytes);
  if (format === "uf2") return observeUf2(bytes);
  if (format === "uimage") return observeUimage(bytes);
  return unrecognized("Expected Intel HEX, UF2 or legacy U-Boot uImage.");
}

// Intel HEX record fields, documented by Microchip.
// https://onlinedocs.microchip.com/oxy/GUID-BB433107-FD4E-4D28-BB58-9D4A58955B1A-en-US-9/GUID-DF9E479D-6BA8-49E3-A2A5-997BBA49D34D.html
function observeIntelHex(bytes: Buffer) {
  const format = "intel-hex";
  const typeCounts = [0, 0, 0, 0, 0, 0];
  let payloadBytes = 0;
  let recordCount = 0;
  let eofSeen = false;
  const fields = () => ({ typeCounts, payloadBytes, recordCount, eofSeen });
  for (let at = 0, lines = 0; at < bytes.length; lines++) {
    if (lines === recordLimit) return partial(format, "Intel HEX line limit reached.", fields());
    const newline = bytes.subarray(at, at + 524).indexOf(0x0a);
    const end = newline === -1 ? Math.min(bytes.length, at + 524) : at + newline;
    const dataEnd = bytes[end - 1] === 0x0d ? end - 1 : end;
    const line = bytes.toString("latin1", at, dataEnd);
    at = newline === -1 ? end : end + 1;
    if (line === "") continue;
    if (eofSeen) return partial(format, "Intel HEX has data after its end-of-file record.", fields());
    if (!/^:(?:[0-9a-f]{2}){5,260}$/iu.test(line)) return partial(format, "Invalid Intel HEX record encoding.", fields());
    const record = Buffer.from(line.slice(1), "hex");
    const count = record[0];
    const addressOffset = record.readUInt16BE(1);
    const type = record[3];
    if (count + 5 !== record.length || type > 5 || type !== 0 && (addressOffset !== 0 || count !== [0, 0, 2, 4, 2, 4][type])) {
      return partial(format, "Intel HEX record type and length disagree.", fields());
    }
    const checksum = record.reduce((sum, byte) => sum + byte, 0);
    if (checksum % 256 !== 0) return partial(format, "Intel HEX record checksum does not match.", fields());
    typeCounts[type]++;
    recordCount++;
    if (type === 0) payloadBytes += count;
    if (type === 1) eofSeen = true;
  }
  return eofSeen ? observed(format, fields()) : partial(format, "Intel HEX has no end-of-file record.", fields());
}

// Microsoft UF2 file format, 512-byte block framing.
// https://github.com/microsoft/uf2#file-format
function observeUf2(bytes: Buffer) {
  const format = "uf2";
  const observedBlocks = Math.floor(bytes.length / uf2BlockBytes);
  const groups = new Map<number | null, { declared: number; numbers: Set<number> }>();
  const reasons = new Set<string>();
  let blockCount = 0;
  let payloadBytes = 0;
  let nonFlashBlocks = 0;
  if (observedBlocks === 0 || bytes.length % uf2BlockBytes !== 0) reasons.add("Truncated UF2 block.");
  if (observedBlocks > recordLimit) reasons.add("UF2 block limit reached.");
  for (let index = 0; index < Math.min(observedBlocks, recordLimit); index++) {
    const at = index * uf2BlockBytes;
    if (bytes.readUInt32LE(at) !== uf2Start || bytes.readUInt32LE(at + 4) !== 0x9e5d5157
      || bytes.readUInt32LE(at + 508) !== 0x0ab16f30) {
      reasons.add("Invalid UF2 block markers.");
      break;
    }
    const flags = bytes.readUInt32LE(at + 8);
    const payload = bytes.readUInt32LE(at + 16);
    const number = bytes.readUInt32LE(at + 20);
    const declared = bytes.readUInt32LE(at + 24);
    const family = flags & 0x2000 ? bytes.readUInt32LE(at + 28) : null;
    const payloadLimit = flags & 0x4000 ? 452 : 476;
    if (payload > payloadLimit || number >= declared) {
      reasons.add("Invalid UF2 block size or number.");
      break;
    }
    let group = groups.get(family);
    if (group === undefined) {
      groups.set(family, group = { declared, numbers: new Set<number>() });
    }
    if (group.declared !== declared || group.numbers.has(number)) reasons.add("UF2 block declarations conflict.");
    group.numbers.add(number);
    blockCount++;
    payloadBytes += payload;
    if (flags & 1) nonFlashBlocks++;
  }
  if ([...groups.values()].some((group) => group.numbers.size !== group.declared)) reasons.add("UF2 declares blocks that were not observed.");
  const fields = { blockCount, payloadBytes, nonFlashBlocks, familyIds: [...groups.keys()].flatMap((id) => id === null ? [] : [hex(id)]) };
  return reasons.size ? partial(format, [...reasons].join(" "), fields) : observed(format, fields);
}

// U-Boot legacy image header and payload checksum.
// https://github.com/u-boot/u-boot/blob/master/include/image.h
function observeUimage(bytes: Buffer) {
  const format = "uimage";
  if (bytes.length < 64) return partial(format, "Truncated legacy uImage header.");
  const header = Buffer.from(bytes.subarray(0, 64));
  header.writeUInt32BE(0, 4);
  const payloadBytes = bytes.readUInt32BE(12);
  const headerCrcMatches = crc32(header) === bytes.readUInt32BE(4);
  const payloadCrcMatches = hasBytes(bytes.length, 64, payloadBytes)
    ? crc32(bytes.subarray(64, 64 + payloadBytes)) === bytes.readUInt32BE(24) : null;
  const nameField = bytes.subarray(32, 64);
  const nameEnd = nameField.indexOf(0);
  const fields = { payloadBytes, headerCrcMatches, payloadCrcMatches,
    os: bytes[28], architecture: bytes[29], imageType: bytes[30], compression: bytes[31],
    name: utf8Label(nameEnd === -1 ? nameField : nameField.subarray(0, nameEnd)) };
  if (payloadCrcMatches === null) return partial(format, "Declared legacy uImage payload exceeds the file.", fields);
  if (!headerCrcMatches || !payloadCrcMatches) return partial(format, "Legacy uImage CRC32 differs.", fields);
  return observed(format, fields);
}
