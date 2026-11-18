import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

export type TextSource = { id: string; path: string; sha256: string };
export type TextLocation = { id: string; line: number; byteOffset: number; sizeBytes: number };
const maxLineBytes = 16 * 1024;
export const maxSourceBytes = 256 * 1024 * 1024;

export function cleanCollectionText(text: string) {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

// After JSON parsing and shape validation, compare with the retained field count
// to detect repeated members, including alternate escape spellings.
export function jsonMemberCount(source: string) {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < source.length; i++) {
    const character = source[i];
    if (quoted && character === "\\") i++;
    else if (character === '"') quoted = !quoted;
    else if (!quoted && character === ":") count++;
  }
  return count;
}

export async function scanTextSource(path: string, source: TextSource, byteBudget: number,
  visit: (topic: string, text: string, location: TextLocation) => void,
) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > Math.min(byteBudget, maxSourceBytes)) {
      throw new Error("Collection source must be a regular file within the byte budget.");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const line = Buffer.allocUnsafe(maxLineBytes);
    let filled = 0, byteOffset = 0, rows = 0, bytes = 0;

    function finishLine() {
      rows++;
      let row: unknown;
      let decoded: string;
      try {
        decoded = decoder.decode(line.subarray(0, filled));
        row = JSON.parse(decoded);
      } catch {
        throw new Error(`Invalid UTF-8 JSON at ${source.id} line ${rows}.`);
      }
      if (row === null || typeof row !== "object" || !("topic" in row) || !("text" in row) || Object.keys(row).length !== 2
          || typeof row.topic !== "string" || !row.topic.isWellFormed() || !row.topic.trim() || row.topic.length > 256
          || typeof row.text !== "string" || !row.text.isWellFormed() || jsonMemberCount(decoded) !== 2) {
        throw new Error(`Invalid topic or text at ${source.id} line ${rows}.`);
      }
      const text = cleanCollectionText(row.text);
      if (!text || Buffer.byteLength(text) > 4096) throw new Error(`Invalid cleaned text at ${source.id} line ${rows}.`);
      visit(row.topic, text, { id: source.id, line: rows, byteOffset, sizeBytes: filled });
      byteOffset += filled + 1;
      filled = 0;
    }

    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      bytes += bytesRead;
      if (bytes > stat.size) throw new Error("Collection source length changed during the read.");
      const chunk = buffer.subarray(0, bytesRead);
      digest.update(chunk);
      for (let offset = 0; offset < bytesRead;) {
        const newline = chunk.indexOf(10, offset);
        const end = newline < 0 ? bytesRead : newline;
        if (filled + end - offset > maxLineBytes) throw new Error(`Line too long at ${source.id} line ${rows + 1}.`);
        filled += chunk.copy(line, filled, offset, end);
        if (newline >= 0) finishLine();
        offset = end + 1;
      }
    }
    if (filled > 0) finishLine();
    if (bytes !== stat.size || digest.digest("hex") !== source.sha256) {
      throw new Error(`Collection source digest or length differs for ${source.id}.`);
    }
    return { ...source, bytes, rows };
  } finally {
    await file.close();
  }
}
