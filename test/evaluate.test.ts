import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, type CheckItem, type GateOptions, summary, matches } from "../src/evaluate.ts";

const opts: GateOptions = { settleMs: 45_000, timeoutMs: 3_600_000, ignore: [], gates: [], expect: [] };
const ok = (name: string): CheckItem => ({ name, status: "completed", conclusion: "success" });
const at = (now: number, lastChangeAt = 0) => ({ now, trackedSince: 0, lastChangeAt });

test("all green is still pending inside the settle window, then green", () => {
  const checks = [ok("build"), ok("test")];
  const early = evaluate(checks, opts, at(10_000, 5_000));
  assert.equal(early.state, "pending");
  assert.equal(early.settleAt, 50_000);
  assert.equal(evaluate(checks, opts, at(50_000, 5_000)).state, "success");
});

test("a commit where no workflow ran (path filters) goes green after settling", () => {
  assert.equal(evaluate([], opts, at(10_000)).state, "pending");
  assert.equal(evaluate([], opts, at(45_000)).state, "success");
});

test("a failure fails the gate at once, even while others run", () => {
  const v = evaluate(
    [ok("build"), { name: "test", status: "completed", conclusion: "failure" }, { name: "e2e", status: "in_progress", conclusion: null }],
    opts,
    at(1_000),
  );
  assert.equal(v.state, "failure");
  assert.match(v.title, /test/);
});

test("skipped and neutral count as passing, unknown conclusions do not", () => {
  const passing = [ok("a"), { name: "b", status: "completed", conclusion: "skipped" }, { name: "c", status: "completed", conclusion: "neutral" }];
  assert.equal(evaluate(passing, opts, at(60_000)).state, "success");
  const odd = [...passing, { name: "d", status: "completed", conclusion: "something_new" }];
  assert.equal(evaluate(odd, opts, at(60_000)).state, "pending");
});

test("ignored checks never block or fail the gate", () => {
  const checks = [ok("build"), { name: "flaky", status: "completed", conclusion: "failure" }];
  assert.equal(evaluate(checks, { ...opts, ignore: ["flaky"] }, at(60_000)).state, "success");
});

test("an expected check that never appears blocks green and fails on timeout", () => {
  const o = { ...opts, expect: ["build"] };
  assert.equal(evaluate([ok("lint")], o, at(60_000)).state, "pending");
  const late = evaluate([ok("lint")], o, { now: 3_600_000, trackedSince: 0, lastChangeAt: 0 });
  assert.equal(late.state, "failure");
  assert.match(late.title, /never reported: build/);
});

test("checks still running at the timeout fail the gate", () => {
  const v = evaluate([{ name: "e2e", status: "queued", conclusion: null }], opts, { now: 3_600_000, trackedSince: 0, lastChangeAt: 0 });
  assert.equal(v.state, "failure");
  assert.match(v.title, /still running: e2e/);
});

test("commit statuses map in: error fails, pending waits", () => {
  assert.equal(evaluate([{ name: "ci/legacy", status: "completed", conclusion: "error" }], opts, at(60_000)).state, "failure");
  assert.equal(evaluate([{ name: "ci/legacy", status: "pending", conclusion: null }], opts, at(60_000)).state, "pending");
});

test("other gates are not waited for while running, but their failure counts", () => {
  const o = { ...opts, gates: ["merge-gatekeeper"] };
  const t = { now: 100_000, trackedSince: 0, lastChangeAt: 0 };
  assert.equal(evaluate([{ name: "merge-gatekeeper", status: "in_progress", conclusion: null }], o, t).state, "success");
  const hidden = evaluate([{ name: "merge-gatekeeper", status: "completed", conclusion: "failure" }], o, t);
  assert.equal(hidden.state, "failure", "a failing job named like a gate is not hidden");
});

test("glob matching is linear-ish, even for patterns with many stars", () => {
  const start = performance.now();
  assert.equal(matches("a".repeat(5_000) + "b", "*a*a*a*a*a*a*a*a*c"), false);
  assert.ok(performance.now() - start < 200);
  assert.ok(matches("build (ubuntu, 24)", "build (*)"));
  assert.ok(matches("abc", "a*b*c"));
  assert.ok(matches("abc", "*"));
  assert.ok(matches("aXbYc", "a*c"));
  assert.ok(!matches("abcd", "a*c"));
  assert.ok(matches("a.b", "a.b"));
  assert.ok(!matches("aXb", "a.b"), "dots are literal");
});

test("the summary is capped, keeps failures first and says how many were left out", () => {
  const checks = Array.from({ length: 2_000 }, (_, i) => ({ name: `ok-${i}-${"y".repeat(250)}`, status: "completed", conclusion: "success" }));
  checks.push({ name: "zzz-broken", status: "completed", conclusion: "failure" });
  const text = summary({ state: "failure", title: "", considered: checks }, 10_000);
  assert.ok(text.length <= 10_000);
  assert.match(text.split("\n")[2] ?? "", /zzz-broken/);
  assert.match(text, /and \d+ more/);
});
