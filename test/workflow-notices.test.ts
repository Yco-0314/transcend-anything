import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { executeImprovement } from "../src/improvement-domains.ts";
import { compileWorkflowNotices, replayWorkflowNotices } from "../src/workflow-notices.ts";

const sha = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
const first = "2022-01-03T12:00:00Z";
const second = "2022-05-12T10:00:00Z";
const when = { topic: "June-03" };
const base = { defaultQueue: "open", rules: [{ when: { topic: "protected" }, then: { queue: "keep" } }] };

async function fixture(t: TestContext) {
  const ws = await mkdtemp(join(tmpdir(), "ta-notice-"));
  t.after(() => rm(ws, { recursive: true, force: true }));
  const inputs = join(ws, "inputs");
  await mkdir(inputs);
  async function source(id: string, availableAt: string, queue: string, supersedes?: string[]) {
    const quote = "Apply " + queue + " to June-03.";
    const prefix = "部门公告\n";
    const body = prefix + quote + "\n";
    const changes = JSON.stringify([{ id: id + "-rule", when, then: { queue }, byteOffset: Buffer.byteLength(prefix),
      sizeBytes: Buffer.byteLength(quote), quoteSha256: sha(quote), ...(supersedes && { supersedes }) }]);
    await writeFile(join(inputs, id + ".txt"), body);
    await writeFile(join(inputs, id + ".json"), changes);
    return { id, file: id + ".txt", sha256: sha(body), url: "https://example.org/notices/" + id, availableAt,
      changesFile: id + ".json", changesSha256: sha(changes) };
  }
  async function compile(sources: Awaited<ReturnType<typeof source>>[], at: string) {
    const raw = JSON.stringify({ schemaVersion: 1, base, matchFields: ["topic"], sources });
    const path = join(inputs, "manifest.json");
    await writeFile(path, raw);
    return compileWorkflowNotices(ws, path, sha(raw), at);
  }
  return { ws, inputs, source, compile };
}

test("a proposal uses only notices available by the cutoff and can be replayed without the working sources", async (t) => {
  const f = await fixture(t);
  const early = await f.source("first", first, "closed");
  const later = await f.source("later", second, "open", ["first-rule"]);
  await rm(join(f.inputs, later.file));
  await rm(join(f.inputs, later.changesFile));
  const trial = await f.compile([later, early], first);
  assert.equal(trial.status, "ready");
  const artifact = JSON.parse(await readFile(join(trial.runDirectory, "artifact.json"), "utf8"));
  for (const [topic, queue] of [["June-03", "closed"], ["june-03", "open"], ["protected", "keep"]]) {
    assert.deepEqual(await executeImprovement("workflow", artifact, { topic }), { queue });
  }
  await rm(f.inputs, { recursive: true });
  assert.equal((await replayWorkflowNotices(trial.runDirectory, trial.receiptSha256)).artifactSha256, trial.artifactSha256);
  const files = await readdir(trial.runDirectory);
  assert.ok(!files.some((name) => name.includes(later.sha256) || name.includes(later.changesSha256)));
});

test("an unresolved contradiction withholds the whole candidate until every conflicting assertion is addressed", async (t) => {
  const f = await fixture(t);
  const a = await f.source("a", first, "open");
  const b = await f.source("b", first, "closed");
  const partial = await f.source("partial", second, "open", ["a-rule"]);
  const trial = await f.compile([b, partial, a], second);
  assert.equal(trial.status, "blocked");
  assert.equal(trial.artifactSha256, null);
  assert.deepEqual(trial.conflicts[0].assertions, ["b-rule", "partial-rule"]);
  assert.ok(!(await readdir(trial.runDirectory)).includes("artifact.json"));
  assert.equal((await replayWorkflowNotices(trial.runDirectory, trial.receiptSha256)).status, "blocked");
  const resolved = await f.source("resolution", "2022-06-01T16:00:00Z", "closed", ["b-rule", "partial-rule"]);
  const corrected = await f.compile([resolved, b, partial, a], resolved.availableAt);
  assert.equal(corrected.status, "ready");
  assert.deepEqual(JSON.parse(await readFile(join(corrected.runDirectory, "artifact.json"), "utf8")).rules[0],
    { when, then: { queue: "closed" } });
  await writeFile(join(trial.runDirectory, "artifact.json"), "{}");
  await assert.rejects(replayWorkflowNotices(trial.runDirectory, trial.receiptSha256), /conflicted.*candidate/i);
});

test("validates timestamps, citation content, source and assertion digests, and candidate bytes", async (t) => {
  const f = await fixture(t);
  const a = await f.source("a", first, "closed");
  const saved = await f.compile([a], first);
  await assert.rejects(f.compile([a], "2022-02-31T12:00:00Z"), /calendar instant/i);
  await assert.rejects(f.compile([{ ...a, file: "../outside" }], first), /source/i);
  await assert.rejects(f.compile([{ ...a, sha256: sha("other source") }], first), /digest differs/i);
  await assert.rejects(f.compile([{ ...a, changesSha256: sha("other review") }], first), /digest differs/i);
  const p = join(f.inputs, a.changesFile);
  const rows = JSON.parse(await readFile(p, "utf8"));
  rows[0].byteOffset = 0;
  const changed = JSON.stringify(rows);
  await writeFile(p, changed);
  await assert.rejects(f.compile([{ ...a, changesSha256: sha(changed) }], first), /citation differs/i);
  await writeFile(join(saved.runDirectory, "artifact.json"), "{}");
  await assert.rejects(replayWorkflowNotices(saved.runDirectory, saved.receiptSha256), /candidate differs/i);
  await assert.rejects(replayWorkflowNotices(saved.runDirectory, sha("other receipt")), /receipt digest/i);
});
