import { hasBytes, hex, inventoryLimit, utf8Label } from "./artifact-format.ts";

type FrameSection = { name: string | null; address: string; byteOffset: number | null;
  sizeBytes: number | null; validFileRange: boolean };
type FrameIo = { little: boolean; u32: (at: number) => number };

type Integer = { value: number; next: number } | null;
function uleb(bytes: Buffer, at: number, limit: number): Integer {
  let value = 0n, shift = 0n;
  for (let count = 0; count < 10 && at < limit; count++, at++) {
    const byte = bytes[at];
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return value <= BigInt(Number.MAX_SAFE_INTEGER) ? { value: Number(value), next: at + 1 } : null;
    shift += 7n;
  }
  return null;
}
function sleb(bytes: Buffer, at: number, limit: number): Integer {
  let value = 0n, shift = 0n, byte = 0;
  for (let count = 0; count < 10 && at < limit; count++, at++) {
    byte = bytes[at];
    value |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if (!(byte & 0x80)) {
      if ((byte & 0x40) && shift < 64n) value |= -1n << shift;
      return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? { value: Number(value), next: at + 1 } : null;
    }
  }
  return null;
}

// DWARF .eh_frame CIE/FDE framing, limited to the reviewed zR + pcrel|sdata4 profile.
// https://refspecs.linuxfoundation.org/LSB_5.0.0/LSB-Core-generic/LSB-Core-generic/ehframechpt.html
export function readElfUnwind(bytes: Buffer, sections: FrameSection[], io: FrameIo, errors: Set<string>) {
  const { little, u32 } = io;
  const cies: Record<string, unknown>[] = [];
  const ranges: Record<string, unknown>[] = [];
  let discardedRanges = 0;
  const frames = sections.filter(section => section.name === ".eh_frame");
  if (!frames.length) return { ehFrame: null, cies, ranges, discardedRanges };
  if (frames.length !== 1) {
    errors.add("ELF declares ambiguous .eh_frame sections.");
    return { ehFrame: null, cies, ranges, discardedRanges };
  }
  const section = frames[0];
  if (!section.validFileRange || section.byteOffset === null || section.sizeBytes === null) {
    errors.add("The .eh_frame section is outside the file.");
    return { ehFrame: null, cies, ranges, discardedRanges };
  }
  const start = section.byteOffset;
  const limit = start + section.sizeBytes;
  const cieByOffset = new Map<number, { index: number; encoding: number }>();
  let at = start, fdes = 0;
  while (at < limit) {
    if (!hasBytes(limit, at, 4)) {
      errors.add("A truncated .eh_frame record lacks its length.");
      break;
    }
    const length = u32(at);
    if (length === 0) break;
    if (length === 0xffffffff) {
      errors.add("64-bit .eh_frame records are not supported by this profile.");
      break;
    }
    const end = at + 4 + length;
    if (length < 4 || !hasBytes(limit, at, length + 4)) {
      errors.add("A .eh_frame record length exceeds the declared section.");
      break;
    }
    const id = u32(at + 4);
    if (id === 0) {
      if (cies.length >= inventoryLimit) {
        errors.add("CIE record limit reached.");
        break;
      }
      const parsed = readCie(bytes, at, end, cies.length);
      if (!parsed) {
        errors.add("A CIE has an unsupported or invalid augmentation.");
        break;
      }
      const { index, encoding } = parsed;
      cieByOffset.set(at - start, { index, encoding });
      cies.push(parsed.record);
    } else {
      if (++fdes > inventoryLimit) {
        errors.add("FDE record limit reached.");
        break;
      }
      const cieField = at + 4;
      const cieOffset = cieField - start - id;
      const cie = cieByOffset.get(cieOffset);
      if (!cie) {
        errors.add("An FDE refers to an unavailable CIE.");
        at = end;
        continue;
      }
      if (cie.encoding !== 0x1b || !hasBytes(end, at + 8, 8)) {
        errors.add("An FDE uses an unsupported pointer encoding or is truncated.");
        at = end;
        continue;
      }
      const location = at + 8;
      const raw = little ? bytes.readInt32LE(location) : bytes.readInt32BE(location);
      const size = u32(location + 4);
      if (raw === 0) {
        discardedRanges++;
        at = end;
        continue;
      }
      const rangeStart = BigInt(section.address) + BigInt(location - start) + BigInt(raw);
      if (rangeStart < 0n) {
        errors.add("An FDE resolves to a negative address.");
        at = end;
        continue;
      }
      ranges.push({ index: ranges.length, start: hex(rangeStart), end: hex(rangeStart + BigInt(size)),
        size: String(size), cieIndex: cie.index, byteOffset: at, sizeBytes: end - at });
    }
    at = end;
  }
  return { ehFrame: { byteOffset: start, sizeBytes: section.sizeBytes }, cies, ranges, discardedRanges };
}

function readCie(bytes: Buffer, at: number, end: number, index: number) {
  let cursor = at + 8;
  if (cursor >= end) return null;
  const version = bytes[cursor++];
  if (version !== 1 && version !== 3) return null;
  const terminator = bytes.indexOf(0, cursor);
  if (terminator < 0 || terminator >= end) return null;
  const augmentation = utf8Label(bytes.subarray(cursor, terminator));
  if (augmentation !== "zR") return null;
  cursor = terminator + 1;
  const code = uleb(bytes, cursor, end);
  if (!code) return null;
  const data = sleb(bytes, code.next, end);
  if (!data) return null;
  const returnAddress = uleb(bytes, data.next, end);
  if (!returnAddress) return null;
  const augmentationLength = uleb(bytes, returnAddress.next, end);
  if (!augmentationLength || augmentationLength.value !== 1) return null;
  const augmentationStart = augmentationLength.next;
  const augmentationEnd = augmentationStart + augmentationLength.value;
  if (augmentationEnd > end) return null;
  const encoding = bytes[augmentationStart];
  return { index, encoding, record: { index, version, augmentation, codeAlignment: code.value,
    dataAlignment: data.value, returnAddressRegister: returnAddress.value, pointerEncoding: encoding,
    instructionBytes: end - augmentationEnd, byteOffset: at, sizeBytes: end - at } };
}
