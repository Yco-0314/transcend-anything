import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { inspectArtifact } from "../src/artifact-observer.ts";
import { observeSqlite } from "../src/artifact-sqlite.ts";

function fixture(sql: string) {
  const dir = mkdtempSync(join(tmpdir(), "ta-sqlite-"));
  try {
    const path = join(dir, "fixture.sqlite");
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
      return {
        rows: db.prepare(`SELECT type, name, tbl_name AS tableName, rootpage AS rootPage
          FROM sqlite_schema ORDER BY rowid`).all().map((row) => ({ ...row })),
        pageSize: db.prepare("PRAGMA page_size").get().page_size,
        pageCount: db.prepare("PRAGMA page_count").get().page_count,
        bytes: readFileSync(path),
      };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("SQLite metadata agrees with sqlite_schema and excludes SQL definitions and table data", () => {
  const { bytes, rows, pageSize, pageCount } = fixture(`
    PRAGMA page_size = 1024;
    CREATE TABLE inventory(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
    CREATE INDEX by_name ON inventory(name COLLATE NOCASE);
    CREATE VIEW items AS SELECT name FROM inventory WHERE name != 'ddl_only_marker';
    CREATE TRIGGER added AFTER INSERT ON inventory BEGIN SELECT 1; END;
    INSERT INTO inventory(name) VALUES ('row_only_marker');
  `);
  const metadata = observeSqlite(bytes);
  assert.deepEqual(metadata, {
    format: "sqlite", status: "observed", scope: "main database file", pageSize, pageCount,
    pageCountSource: "header", readVersion: 1, writeVersion: 1, schemaFormat: 4,
    encoding: "UTF-8", schemaObjects: rows,
  });
  assert.doesNotMatch(JSON.stringify(metadata), /ddl_only_marker|row_only_marker/u);
  assert.deepEqual(inspectArtifact("inspect-sqlite-metadata", bytes), metadata);
  assert.deepEqual(inspectArtifact("inspect-artifact", bytes), metadata);
});

test("SQLite metadata follows interior schema pages and overflow records in all text encodings", () => {
  for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"]) {
    const name = `表🧩_${"a".repeat(160)}`;
    const { bytes, rows } = fixture(`
      PRAGMA page_size = 512;
      PRAGMA encoding = '${encoding}';
      CREATE TABLE "${name}"(data TEXT DEFAULT '${"only_sql".repeat(600)}');
      ${Array.from({ length: 40 }, (_, index) => `CREATE VIEW "view_${index}_棋" AS SELECT data FROM "${name}";`).join("\n")}
    `);
    assert.equal(bytes[100], 0x05);
    const metadata = observeSqlite(bytes);
    assert.equal(metadata.status, "observed");
    assert.equal(metadata.encoding, encoding);
    assert.deepEqual(metadata.schemaObjects, rows);
    assert.doesNotMatch(JSON.stringify(metadata), /only_sql/u);
  }
});

test("SQLite metadata honors the 65536-byte page sentinel and file-size fallback", () => {
  const { bytes, pageCount } = fixture("PRAGMA page_size = 65536; VACUUM;");
  assert.equal(bytes.readUInt16BE(16), 1);
  assert.equal(bytes.readUInt16BE(105), 0);
  bytes.writeUInt32BE(1234, 28);
  bytes.writeUInt32BE(bytes.readUInt32BE(24) + 1, 92);
  assert.deepEqual(observeSqlite(bytes), {
    format: "sqlite", status: "observed", scope: "main database file", pageSize: 65536,
    pageCount, pageCountSource: "file-size", readVersion: 1, writeVersion: 1,
    schemaFormat: 0, encoding: null, schemaObjects: [],
  });
});

test("SQLite metadata identifies checkpointed WAL-mode main files", () => {
  const { bytes, rows } = fixture(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE persisted(value TEXT);
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  const metadata = observeSqlite(bytes);
  assert.equal(metadata.status, "observed");
  assert.equal(metadata.scope, "main database file");
  assert.equal(metadata.readVersion, 2);
  assert.equal(metadata.writeVersion, 2);
  assert.deepEqual(metadata.schemaObjects, rows);
});

test("SQLite metadata reports truncated files and corrupt schema pointers as partial", () => {
  const { bytes, rows } = fixture("PRAGMA page_size = 512; CREATE TABLE x(i);");
  assert.equal(observeSqlite(Buffer.from("not sqlite")).status, "unrecognized");
  assert.match(observeSqlite(bytes.subarray(0, 99)).reason, /header/u);
  const truncated = observeSqlite(bytes.subarray(0, 512));
  assert.equal(truncated.status, "partial");
  assert.match(truncated.reason, /database size/u);
  assert.deepEqual(truncated.schemaObjects, rows);
  const invalidPageSize = Buffer.from(bytes);
  invalidPageSize.writeUInt16BE(768, 16);
  assert.match(observeSqlite(invalidPageSize).reason, /page size/u);
  const invalidCell = Buffer.from(bytes);
  invalidCell.writeUInt16BE(105, 108);
  const corrupt = observeSqlite(invalidCell);
  assert.equal(corrupt.status, "partial");
  assert.match(corrupt.reason, /cell pointer/u);
  assert.deepEqual(corrupt.schemaObjects, []);
});

test("SQLite metadata refuses schema page cycles and caps the number of schema objects", () => {
  const { bytes, rows } = fixture(`
    PRAGMA page_size = 512;
    ${Array.from({ length: 1025 }, (_, index) => `CREATE TABLE table_${index}(data);`).join("\n")}
  `);
  const limited = observeSqlite(bytes);
  assert.equal(limited.status, "partial");
  assert.match(limited.reason, /object limit/u);
  assert.deepEqual(limited.schemaObjects, rows.slice(0, 1024));
  const cyclic = Buffer.from(bytes);
  assert.equal(cyclic[100], 0x05);
  const firstInteriorCell = cyclic.readUInt16BE(112);
  cyclic.writeUInt32BE(1, firstInteriorCell);
  const corrupt = observeSqlite(cyclic);
  assert.equal(corrupt.status, "partial");
  assert.match(corrupt.reason, /reused schema page/u);
});

test("SQLite metadata reports a cyclic overflow chain and rejects excessive record sizes", () => {
  const { bytes, pageSize } = fixture(`
    PRAGMA page_size = 512;
    CREATE TABLE long_schema(value TEXT DEFAULT '${"droplet".repeat(800)}');
  `);
  assert.equal(bytes[100], 0x0d);
  assert.equal(bytes.readUInt16BE(103), 1);
  const firstOverflowPage = bytes.readUInt32BE(pageSize - bytes[20] - 4);
  const overflowOffset = (firstOverflowPage - 1) * pageSize;
  assert.ok(overflowOffset > pageSize && overflowOffset < bytes.length);
  assert.notEqual(bytes.readUInt32BE(overflowOffset), 0);
  const cyclic = Buffer.from(bytes);
  cyclic.writeUInt32BE(firstOverflowPage, overflowOffset);
  const overflow = observeSqlite(cyclic);
  assert.equal(overflow.status, "partial");
  assert.match(overflow.reason, /reused schema page/u);

  const excessive = Buffer.from(bytes);
  const leafCell = excessive.readUInt16BE(108);
  excessive.set([0xff, 0xff, 0x7f], leafCell);
  const record = observeSqlite(excessive);
  assert.equal(record.status, "partial");
  assert.match(record.reason, /record byte limit/u);
});
