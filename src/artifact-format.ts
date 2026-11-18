export const inventoryLimit = 1024;
export const labelLimit = 1024;

export function observed(format: string, fields: Record<string, unknown> = {}) {
  return { format, status: "observed", ...fields };
}

export function partial(format: string, reason: string, fields: Record<string, unknown> = {}) {
  return { format, status: "partial", reason, ...fields };
}

export function unrecognized(reason: string, fields: Record<string, unknown> = {}) {
  return { format: "unknown", status: "unrecognized", reason, ...fields };
}

export function hasBytes(length: number, offset: number, size: number): boolean {
  return Number.isSafeInteger(offset) && Number.isSafeInteger(size) && offset >= 0 && size >= 0 && size <= length - offset;
}

export function safeNumber(value: bigint): number | null {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

export function hex(value: number | bigint): string {
  return "0x" + value.toString(16);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function utf8Label(bytes: Buffer): string | null {
  if (bytes.length > labelLimit) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

export function nulLabel(bytes: Buffer, start: number, limit: number): string | null {
  if (start < 0 || start >= limit) return null;
  const field = bytes.subarray(start, Math.min(limit, start + labelLimit + 1));
  const end = field.indexOf(0);
  return end === -1 ? null : utf8Label(field.subarray(0, end));
}
