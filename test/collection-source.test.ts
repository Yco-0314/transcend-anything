import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { scanTextSource, type TextLocation } from "../src/collection-source.ts";

async function source(t: TestContext, bytes: string) {
  const folder = await mkdtemp(join(tmpdir(), "ta-collection-member-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "input.jsonl");
  await writeFile(path, bytes);
  const info = { id: "input", path: "input.jsonl", sha256: createHash("sha256").update(bytes).digest("hex") };
  const rows: { topic: string; text: string; location: TextLocation }[] = [];
  const visit = (topic: string, text: string, location: TextLocation) => rows.push({ topic, text, location });
  return { rows, scan: () => scanTextSource(path, info, Buffer.byteLength(bytes), visit) };
}

test("collection source preserves punctuation, escaped names and UTF-8 text with exactly two string members", async (t) => {
  const first = String.raw`{"\u0074ext":"  Café: \"a,b\" \\ 值 \t then  ","\u0074opic":"returns"}`;
  const second = String.raw`{"topic":"shipping","text":"prefix: {\",\"}"}`;
  const stream = first + "\r\n" + second;
  const { rows, scan } = await source(t, stream);
  assert.equal((await scan()).rows, 2);
  assert.deepEqual(rows, [
    { topic: "returns", text: 'Café: "a,b" \\ 值 then',
      location: { id: "input", line: 1, byteOffset: 0, sizeBytes: Buffer.byteLength(first + "\r") } },
    { topic: "shipping", text: 'prefix: {","}',
      location: { id: "input", line: 2, byteOffset: Buffer.byteLength(first + "\r\n"), sizeBytes: Buffer.byteLength(second) } },
  ]);
});

test("collection source rejects duplicate members, including alternate escaped spellings", async (t) => {
  const malformed = [
    '{"topic":"other","topic":"returns","text":"value"}',
    String.raw`{"topic":"returns","text":"value","\u0074ext":"other value"}`,
    String.raw`{"topic":{"ignored":true},"\u0074opic":"returns","text":"value"}`,
  ];
  for (const row of malformed) {
    const { rows, scan } = await source(t, row);
    await assert.rejects(scan(), /Invalid topic or text at input line 1/u);
    assert.deepEqual(rows, []);
  }
});
