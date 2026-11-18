import assert from "node:assert/strict";
import { test } from "node:test";
import { proposeFeedbackWindows, validateFeedbackWindowPlanning } from "../src/feedback-window.ts";
import { executeImprovement } from "../src/improvement-domains.ts";
import { findFeedbackWindowSites } from "../src/javascript-source.ts";

const data = ["a", "b", "c", "d", "e", "f", "g"];
const future = ["h", "i", "j", "k", "l", "m", "n", "o", "p"];
function artifact(body: string) { return { source: "export const run = rows => " + body, entrypoint: "run" }; }
function label(id: string, input: unknown, observed: unknown, expected: unknown) {
  return { runId: id, input, expected, output: { status: "returned", output: observed } };
}

test("a changed nested array directs an edit to the correct site and preserves the leading offset", async () => {
  const a = artifact("({box: {keep: rows.slice(0,1), change: rows.slice(1,2)}})");
  const answer = (rows: string[]) => ({box: {keep: rows.slice(0,1), change: rows.slice(1,4)}});
  const example = label("1", data, await executeImprovement("coding", a, data), answer(data));
  const { candidates, planning } = await proposeFeedbackWindows(a, [example], 1);
  assert.equal(candidates[0].source, a.source.replace("1,2", "1,4"));
  assert.deepEqual(await executeImprovement("coding", candidates[0], future), answer(future));
  assert.deepEqual(planning, {sites: 2, reviewed: 1, probes: 3, failedProbes: 0, proposed: 1});
  validateFeedbackWindowPlanning(planning, candidates.length);
});

test("earlier ranking breaks an ambiguous cap tie, and a second complete correction can decide it", async () => {
  const a = artifact("rows.slice(-2)");
  const batch = ["a", "b", "c"];
  const feedback = label("1",batch,batch.slice(-2),batch);
  const finite = await proposeFeedbackWindows(a, [feedback], 1);
  const open = await proposeFeedbackWindows(a, [feedback], 1, ["all-items"]);
  assert.deepEqual(await executeImprovement("coding", finite.candidates[0], future), future.slice(-3));
  assert.deepEqual(await executeImprovement("coding", open.candidates[0], future), future);
  const veto = label("2", data, data.slice(-2), data.slice(-3));
  const confirmed = await proposeFeedbackWindows(a, [feedback, veto], 2, ["all-items"]);
  assert.deepEqual(confirmed.candidates, finite.candidates);
  validateFeedbackWindowPlanning(confirmed.planning, 1);
});

test("an already open slice can acquire a bound; a shifted interval may retain both negative offsets", async () => {
  const a = artifact("rows.slice(0)");
  const cap = await proposeFeedbackWindows(a, [label("1", data, data, data.slice(0,3))], 1);
  assert.deepEqual(await executeImprovement("coding", cap.candidates[0], future), future.slice(0,3));
  const b = artifact("rows.slice(-4, -2)");
  const shifted = await proposeFeedbackWindows(b, [label("2", data, data.slice(-4,-2), data.slice(-5,-3))], 1);
  assert.deepEqual(await executeImprovement("coding", shifted.candidates[0], future), future.slice(-5,-3));
});

test("a later review can supply an endpoint hidden by clipping in the first review", async () => {
  const a = artifact("rows.slice(0,2)");
  const short = data.slice(0,3);
  const feedback = [label("short", short, short.slice(0,2), short), label("long", data, data.slice(0,2), data.slice(0,4))];
  const report = await proposeFeedbackWindows(a, feedback, 1);
  assert.deepEqual(await executeImprovement("coding", report.candidates[0], future), future.slice(0,4));
  validateFeedbackWindowPlanning(report.planning, 1);
});

test("empty corrected suffix stays empty on later inputs and comments outside literals remain", async () => {
  const a = artifact("rows.slice(/*start*/ -1,)");
  const { candidates } = await proposeFeedbackWindows(a, [label("1",data,data.slice(-1),[])], 1);
  assert.ok(candidates[0].source.includes("/*start*/"));
  assert.deepEqual(await executeImprovement("coding", candidates[0], []), []);
  assert.deepEqual(await executeImprovement("coding", candidates[0], future), []);
});

test("no observed array difference, noncontiguous demand or a denied expansion cannot produce a proposed repair", async () => {
  const a = artifact("rows.slice(0,2)");
  for (const feedback of [[], [label("pass", data, data.slice(0,2), data.slice(0,2))],
    [{ runId: "failure", input: data, expected: ["a"], output: { status: "failed" } }]]) {
    const report = await proposeFeedbackWindows(a, feedback, 2);
    assert.deepEqual(report.candidates, []);
    assert.equal(report.planning.probes, 0);
  }
  const impossible = await proposeFeedbackWindows(a, [label("1",data,data.slice(0,2),["a","c"])], 3);
  assert.equal(impossible.candidates.length, 0);
  assert.equal(impossible.planning.probes, 1);
  const fragile = artifact("{const out = rows.slice(0,2); if (out.length > 4) throw Error(); return out;}");
  const failed = await proposeFeedbackWindows(fragile,[label("2", data, data.slice(0,2), data.slice(0,3))], 3);
  assert.deepEqual(failed.planning, {sites: 1, reviewed: 1, probes: 1, failedProbes: 1, proposed: 0});
  validateFeedbackWindowPlanning(failed.planning, 0);
  assert.throws(() => validateFeedbackWindowPlanning({...failed.planning, proposed: 1}, 1), /evidence/i);
});

test("only parses ordinary call sites with literal arguments", () => {
  const source = [
    'const text = ".slice(0, 2)"; // a.slice(1, 2)',
    "const regex = /x.slice(0,2)/; const b = `comment .slice(-2)`;",
    "new x.slice(0,2); x?.slice(0,2); x.slice?.(-2); x.slice(-/*signed*/2); x.slice(2, f()); x.slice(1n);",
    "x.slice(-0x3, -1); x.slice(1, 0b10,)",
  ].join("\n");
  assert.deepEqual(findFeedbackWindowSites(source).map(s => [s.first.value,s.second?.value]),[[-3,-1],[1,2]]);
  assert.equal(findFeedbackWindowSites("x.slice(1, 2);".repeat(12)).length, 8);
  assert.deepEqual(findFeedbackWindowSites("x.slice("), []);
});
