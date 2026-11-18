import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { projectNoticeRows } from "../src/workflow-notice-jsonl.ts";

const mapping = {
  schemaVersion: 1, format: "jsonl", idField: "ref", whenFields: { topic: "date", hasOrderId: "hasOrder" },
  actionField: "change", actions: { add: { queue: "special" }, remove: { followUp: "review" } }, supersedesField: "replaces",
};
const fields = ["topic", "hasOrderId"];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("JSONL projection binds reviewed assertions to precise UTF-8 record bytes across CRLF and empty lines", () => {
  const first = ' {"ref":"a","date":"春","hasOrder":false,"change":"add","label":"公告"} ';
  const last = '{"ref":"b","date":"夏","hasOrder":true,"change":"remove","replaces":["a"]}';
  const prefix = "\r\n" + first + "\r\n\n";
  const evidence = Buffer.from(prefix + last);
  assert.deepEqual(projectNoticeRows(evidence, mapping, fields), [
    { id: "a", when: { topic: "春", hasOrderId: false }, then: { queue: "special" },
      byteOffset: 2, sizeBytes: Buffer.byteLength(first), quoteSha256: sha(first) },
    { id: "b", when: { topic: "夏", hasOrderId: true }, then: { followUp: "review" }, supersedes: ["a"],
      byteOffset: Buffer.byteLength(prefix), sizeBytes: Buffer.byteLength(last), quoteSha256: sha(last) },
  ]);
});

const record = { ref: "one", date: "2026-06-01", hasOrder: true, change: "add" };
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

test("mapping fields and action values are exact own members and action values are checked even if unused", () => {
  for (const bad of [
    { ...mapping, format: "csv" }, { ...mapping, script: "field.value" },
    { ...mapping, whenFields: { topic: "date" } }, { ...mapping, idField: "" },
    { ...mapping, actions: { add: { queue: "special" }, unused: { script: "return 'special'" } } },
    Object.create(mapping),
  ]) assert.throws(() => projectNoticeRows(bytes(record), bad, fields));
  assert.throws(() => projectNoticeRows(bytes(record), { ...mapping, idField: "toString" }, fields), /missing/i);
  assert.throws(() => projectNoticeRows(bytes({ ...record, change: "constructor" }), mapping, fields), /unknown/i);
  assert.throws(() => projectNoticeRows(bytes({ ...record, change: false }), mapping, fields), /unknown/i);
  const specialKeys = { ...mapping, actions: JSON.parse('{"__proto__":{"queue":"legitimate"}}'), idField: "constructor" };
  const [claim] = projectNoticeRows(bytes({ ...record, constructor: "one", change: "__proto__" }), specialKeys, fields);
  assert.deepEqual((claim as { then: unknown }).then, { queue: "legitimate" });
});

test("JSONL snapshots reject invalid UTF-8, duplicate keys, malformed rows, and missing predicates", () => {
  const body = JSON.stringify(record);
  const invalid = Buffer.concat([Buffer.from(body.slice(0, -1) + ',"notes":"'), Buffer.from([255]), Buffer.from('"}')]);
  assert.throws(() => projectNoticeRows(invalid, mapping, fields));
  assert.throws(() => projectNoticeRows(Buffer.from(body.slice(0, -1) + ',"notes":{"a":1,"\\u0061":2}}'), mapping, fields), /duplicate/i);
  assert.throws(() => projectNoticeRows(Buffer.from(body + "\n{"), mapping, fields));
  assert.throws(() => projectNoticeRows(bytes([record]), mapping, fields), /record/i);
  assert.throws(() => projectNoticeRows(bytes({ ref: "a", change: "add", date: "today" }), mapping, fields), /missing/i);
});

test("limits use record bytes excluding LF or CRLF and count just nonempty records", () => {
  const body = JSON.stringify(record).padEnd(16384);
  assert.equal(projectNoticeRows(Buffer.from(body + "\r\n"), mapping, fields).length, 1);
  assert.throws(() => projectNoticeRows(Buffer.from(body + " \n"), mapping, fields), /16384/);
  const lines = Array.from({ length: 256 }, (_, i) => JSON.stringify({ ...record, ref: "id-" + i }) + "\n\t  \n").join("");
  assert.equal(projectNoticeRows(Buffer.from(lines), mapping, fields).length, 256);
  assert.throws(() => projectNoticeRows(Buffer.from(lines + JSON.stringify(record)), mapping, fields), /too many/i);
  assert.throws(() => projectNoticeRows(Buffer.from("\t\r\n   \n"), mapping, fields), /at least one/i);
});
