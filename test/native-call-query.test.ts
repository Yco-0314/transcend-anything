import assert from "node:assert/strict";
import test from "node:test";
import { queryNativeCalls } from "../src/native-evidence-query.ts";

const functions = ["A", "B", "C", "D"].map((name, i) => ({ name, address: "0x" + (i + 1) + "0" }));
const call = (from: number, to: number | null, site: string) => ({
  caller: functions[from].name, callerAddress: functions[from].address, site,
  byteOffset: 0, kind: to === null ? "indirect" : "direct",
  targetAddress: to === null ? null : functions[to].address, callee: to === null ? null : functions[to].name,
});
const calls = [call(0, 1, "0x10"), call(1, 2, "0x20"), call(2, 0, "0x30"), call(2, null, "0x34"), call(3, 1, "0x40")];
const observation = { status: "observed", functions, calls };
const sites = (result: ReturnType<typeof queryNativeCalls>) => result.edges.map(e => e.site);

test("bounded forward and reverse queries preserve cycles, multiple callers and their evidence", () => {
  const forward = queryNativeCalls(observation, "0x10", "callees", 2);
  assert.deepEqual(forward.nodes.map(n => [n.name, n.depth]), [["A", 0], ["B", 1], ["C", 2]]);
  assert.deepEqual(sites(forward), ["0x10", "0x20"]);
  assert.deepEqual(forward.depthLimitedAt, ["0x30"]);
  const reverse = queryNativeCalls(observation, "0x20", "callers", 1);
  assert.deepEqual(sites(reverse), ["0x10", "0x40"]);
  assert.equal(reverse.unknownTargetSitesInCapture, 1);
  const cycle = queryNativeCalls(observation, "0x10", "callees", 6);
  assert.deepEqual(sites(cycle), ["0x10", "0x20", "0x30", "0x34"]);
  assert.equal(cycle.edges[3].targetAddress, null);
  assert.deepEqual(cycle.depthLimitedAt, []);
});

test("a zero-depth query returns the requested root and reports unexplored call sites", () => {
  assert.deepEqual(queryNativeCalls(observation, "0x0010", "callees", 0).depthLimitedAt, ["0x10"]);
  assert.throws(() => queryNativeCalls(observation, "0x99", "callees", 1), /root/i);
  assert.throws(() => queryNativeCalls(observation, "0x10", "callers", -1), /depth/i);
  assert.throws(() => queryNativeCalls(observation, "0x10", "callers", 33), /depth/i);
});

test("multiple calls to the same function retain separate sites, unresolved numeric targets stay visible", () => {
  const second = { ...calls[0], site: "0x12" };
  const external = { ...calls[0], site: "0x14", targetAddress: "0xff", callee: null };
  const result = queryNativeCalls({ ...observation, calls: [calls[0], second, external] }, "0x10", "callees", 1);
  assert.deepEqual(sites(result), ["0x10", "0x12", "0x14"]);
  assert.deepEqual(result.nodes.map(n => n.name), ["A","B"]);
});

test("an explicit site budget stops before omitting a call silently, with the first unreported site", () => {
  const result = queryNativeCalls(observation, "0x20", "callers", 2, 1);
  assert.deepEqual(sites(result), ["0x10"]);
  assert.deepEqual(result.firstSiteOverBudget, { functionAddress: "0x20", site: "0x40" });
  const zero = queryNativeCalls(observation, "0x10", "callees", 2, 0);
  assert.deepEqual(sites(zero), []);
  assert.deepEqual(zero.firstSiteOverBudget, { functionAddress: "0x10", site: "0x10" });
  assert.equal(queryNativeCalls(observation, "0x10", "callees", 1, 1).firstSiteOverBudget, null);
});
