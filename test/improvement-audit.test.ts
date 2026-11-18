import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const artifact = (source: string) => ({ entrypoint: "run", source: "export const run = " + source });
const anchor = { id: "known", input: { known: true, id: 1 }, expected: "known", protected: true };
const challenge = { id: "unknown", input: { known: false, id: 2 }, expected: "unknown", protected: true };

test("adversarial score control detects a false certainty that the ordinary suite misses", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-mutants-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { auditImprovementEvaluator } = await import("../src/improvement-audit.ts");
  const input = { version: 1, domain: "coding", reference: artifact('({known}) => known ? "known" : "unknown"'),
    suite: [anchor], challenge: [challenge, { ...anchor, id: "known-again", input: { known: true, id: 3 } }],
    mutants: [{ id: "false-certainty", artifact: artifact('() => "known"') },
      { id: "mislabels-everything", artifact: artifact('() => "unknown"') }] };
  const outcome = await auditImprovementEvaluator(workspace, input);
  assert.equal(outcome.status, "blocked");
  assert.deepEqual(outcome.missed, ["false-certainty"]);
  assert.deepEqual(outcome.caught, ["mislabels-everything"]);
  assert.equal(outcome.control.passed, true);
  assert.deepEqual(await readFile(join(outcome.runDirectory, "packet.json"), "utf8").then(JSON.parse), input);
  await assert.rejects(auditImprovementEvaluator(workspace, { ...input, challenge: [{ ...anchor, id: "same-input" }] }),
    /independent/i);
});

test("workflow audits reject challenges that only relabel a suite ticket", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-workflow-audit-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { auditImprovementEvaluator } = await import("../src/improvement-audit.ts");
  const input = { version: 1, domain: "workflow", reference: { defaultQueue: "orders", rules: [] },
    suite: [{ id: "known-order", input: { topic: "order", orderId: "one" }, expected: { queue: "orders" } }],
    challenge: [{ id: "another-label", input: { topic: "order", orderId: "two", requestId: "claimed-fresh" },
      expected: { queue: "orders" } }],
    mutants: [{ id: "wrong-queue", artifact: { defaultQueue: "wrong", rules: [] } }] };
  await assert.rejects(auditImprovementEvaluator(workspace, input), /independent/i);
});
