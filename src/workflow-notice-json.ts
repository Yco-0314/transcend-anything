import { jsonMemberCount } from "./collection-source.ts";

const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeUniqueJson(bytes: Buffer, label: string): unknown {
  const raw = text.decode(bytes);
  const value: unknown = JSON.parse(raw);
  const pending = [value];
  let members = 0;
  while (pending.length) {
    const next = pending.pop();
    if (next !== null && typeof next === "object") {
      for (const item of Object.values(next)) pending.push(item);
      if (!Array.isArray(next)) members += Object.keys(next).length;
    }
  }
  if (members !== jsonMemberCount(raw)) throw new Error("Duplicate JSON member in " + label + ".");
  return value;
}

export function decodeNoticeJson(bytes: Buffer): unknown {
  return decodeUniqueJson(bytes, "notice data");
}
