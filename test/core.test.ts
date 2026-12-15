import { test } from "node:test";
import assert from "node:assert/strict";
import { GateCore, type CoreConfig, type GateState, type Store } from "../src/core.ts";
import type { CheckItem } from "../src/evaluate.ts";
import { GitHubError, type GitHubPort, type Target } from "../src/github.ts";

const cfg: CoreConfig = {
  checkName: "rollcall",
  settleMs: 45_000,
  timeoutMs: 3_600_000,
  debounceMs: 5_000,
  pollMs: 60_000,
  retentionMs: 7 * 24 * 3_600_000,
  ignore: [],
  expect: [],
};
const target: Target = { installationId: 1, owner: "o", repo: "r", sha: "abc" };
const ok = (name: string): CheckItem => ({ name, status: "completed", conclusion: "success" });
const running = (name: string): CheckItem => ({ name, status: "in_progress", conclusion: null });

// In-memory Durable Object storage, fake GitHub and a hand-driven clock.
function harness() {
  let state: GateState | undefined;
  let alarm: number | null = null;
  const clock = { now: 0 };
  const runs: { id: number; state: string; title: string }[] = [];
  const summaries: string[] = [];
  const gh = { checks: [] as CheckItem[], fail: false as boolean | Error, rejectSummaryOnce: false, created: 0, config: null as string | null, configFail: false, configReads: [] as string[] };

  const store: Store = {
    get: async () => (state ? structuredClone(state) : undefined),
    put: async (s) => void (state = structuredClone(s)),
    clear: async () => void ((state = undefined), (alarm = null)),
    getAlarm: async () => alarm,
    setAlarm: async (at) => void (alarm = at),
  };
  const github: GitHubPort = {
    readChecks: async () => {
      if (gh.fail) throw gh.fail instanceof Error ? gh.fail : new Error("boom");
      return gh.checks;
    },
    createGateRun: async () => {
      gh.created++;
      runs.push({ id: gh.created, state: "pending", title: "" });
      return gh.created;
    },
    updateGateRun: async (_t, id, s, title, summary) => {
      if (gh.rejectSummaryOnce) {
        gh.rejectSummaryOnce = false;
        throw new GitHubError("GitHub PATCH check-runs: 422 output.summary is too long", 422, false);
      }
      runs[id - 1] = { id, state: s, title };
      summaries.push(summary);
    },
    readFile: async (_t, path) => {
      gh.configReads.push(path);
      if (gh.configFail) throw new Error("500");
      return gh.config;
    },
  };
  const core = new GateCore(store, github, cfg, () => clock.now, () => {});

  // Fire the alarm if it is due, the way Durable Objects do.
  async function advanceTo(t: number) {
    while (alarm !== null && alarm <= t) {
      clock.now = alarm;
      await core.alarm();
      if (alarm !== null && alarm <= clock.now) alarm = null; // fired and not rescheduled
    }
    clock.now = t;
  }
  const last = () => runs[runs.length - 1];
  return { core, gh, clock, advanceTo, last, runs, summaries, state: () => state, alarm: () => alarm };
}

test("goes green only after the settle window following the last new check", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.checks = [running("build")];
  await h.advanceTo(10_000);
  assert.equal(h.last().state, "pending");

  h.gh.checks = [ok("build")];
  await h.core.observe(target, "check_run.completed", false);
  await h.advanceTo(20_000);
  assert.equal(h.last().state, "pending", "still inside the settle window that began when build appeared");

  await h.advanceTo(60_000);
  assert.equal(h.last().state, "success");
  assert.equal(h.runs.length, 1);
});

test("a check appearing late restarts the settle window", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.checks = [ok("build")];
  await h.advanceTo(40_000); // build seen at 5 s, settle ends at 50 s

  h.gh.checks = [ok("build"), ok("late")];
  await h.core.observe(target, "check_run.completed", false);
  await h.advanceTo(60_000);
  assert.equal(h.last().state, "pending", "late appeared at 45 s, so green not before 90 s");
  await h.advanceTo(91_000);
  assert.equal(h.last().state, "success");
});

test("a failure is published on the next look, without waiting for the rest", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.checks = [running("e2e"), { name: "test", status: "completed", conclusion: "failure" }];
  await h.advanceTo(5_000);
  assert.equal(h.last().state, "failure");
});

test("re-running a failed job on the same commit opens a fresh gate check run", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.checks = [{ name: "test", status: "completed", conclusion: "failure" }];
  await h.advanceTo(5_000);
  assert.equal(h.runs.length, 1);

  h.gh.checks = [running("test")];
  await h.core.observe(target, "check_run.created", false);
  await h.advanceTo(10_000);
  assert.equal(h.runs.length, 2, "new check run instead of re-opening the completed one");
  assert.equal(h.last().state, "pending");

  h.gh.checks = [ok("test")];
  await h.core.observe(target, "check_run.completed", false);
  await h.advanceTo(100_000);
  assert.equal(h.last().state, "success");
  assert.equal(h.runs.length, 2);
});

test("events for commits that are not tracked are ignored unless they may start tracking", async () => {
  const h = harness();
  await h.core.observe(target, "workflow_job.queued", false);
  assert.equal(h.state(), undefined);
  assert.equal(h.runs.length, 0);
  await h.core.observe(target, "check_run.created", true);
  assert.equal(h.runs.length, 1);
});

test("GitHub errors do not throw out of the alarm and are retried later", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.fail = true;
  await h.advanceTo(5_000);
  assert.equal(h.alarm(), 65_000);
  h.gh.fail = false;
  h.gh.checks = [ok("build")];
  await h.advanceTo(200_000);
  assert.equal(h.last().state, "success");
});

test("a finished commit is forgotten after the retention period", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  await h.advanceTo(60_000); // no checks at all: green after settling
  assert.equal(h.last().state, "success");
  await h.advanceTo(cfg.retentionMs + 1);
  assert.equal(h.state(), undefined);
});

test("the config file applies to the commit, read once when tracking starts", async () => {
  const h = harness();
  h.gh.config = "ignore: ['flaky*']\nsettle_seconds: 10\n";
  await h.core.track(target, "pull_request.opened");
  h.gh.config = null; // later changes do not affect a commit already tracked
  h.gh.checks = [ok("build"), { name: "flaky-e2e", status: "completed", conclusion: "failure" }];
  await h.advanceTo(16_000); // checks seen at 5 s, 10 s settle window
  assert.equal(h.last().state, "success");
  assert.deepEqual(h.gh.configReads, [".github/actions-rollcall.yaml"]);
});

test("a broken or unreadable config falls back to defaults and says so on the check", async () => {
  for (const setup of [(h: ReturnType<typeof harness>) => (h.gh.configFail = true), (h: ReturnType<typeof harness>) => (h.gh.config = "settle_seconds: soon")]) {
    const h = harness();
    setup(h);
    await h.core.track(target, "pull_request.opened");
    h.gh.checks = [ok("build")];
    await h.advanceTo(60_000);
    assert.equal(h.last().state, "success");
    assert.match(h.summaries.at(-1) ?? "", /actions-rollcall\.yaml/);
  }
});

test("losing access (uninstalled, suspended, repo removed) forgets the commit at once", async () => {
  for (const status of [404, 403]) {
    const h = harness();
    await h.core.track(target, "pull_request.opened");
    h.gh.fail = new GitHubError(`GitHub POST /app/installations/1/access_tokens: ${status}`, status, false);
    await h.advanceTo(5_000);
    assert.equal(h.state(), undefined, `${status} clears the state`);
    assert.equal(h.alarm(), null, `${status} leaves no alarm behind`);
  }
});

test("a rate limit is not mistaken for lost access", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.fail = new GitHubError("GitHub GET check-runs: 403 API rate limit exceeded", 403, true);
  await h.advanceTo(5_000);
  assert.ok(h.state(), "kept");
  assert.equal(h.alarm(), 65_000);
});

test("other errors back off and stop after the timeout instead of polling forever", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.fail = true;
  const wakeups: number[] = [];
  for (let t = 5_000; h.alarm() !== null && t < 10 * cfg.timeoutMs; ) {
    t = h.alarm()!;
    wakeups.push(t);
    await h.advanceTo(t);
  }
  assert.equal(h.state(), undefined, "given up and cleared");
  assert.deepEqual(wakeups.slice(0, 4), [5_000, 65_000, 185_000, 425_000], "1, 2, 4 minutes...");
  assert.ok(wakeups.length < 15, `${wakeups.length} attempts within the hour`);
  assert.ok(wakeups.at(-1)! <= cfg.timeoutMs + 1, "nothing after the timeout");
});

test("a summary GitHub rejects still publishes the verdict, with a short summary", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.checks = [{ name: "test", status: "completed", conclusion: "failure" }];
  h.gh.rejectSummaryOnce = true;
  await h.advanceTo(5_000);
  assert.equal(h.last().state, "failure");
  assert.match(h.summaries.at(-1) ?? "", /rejected the full summary/);
});

test("a huge matrix with long names still fits the summary limit", async () => {
  const h = harness();
  await h.core.track(target, "pull_request.opened");
  h.gh.checks = Array.from({ length: 3_000 }, (_, i) => ok(`job ${i} ${"x".repeat(300)}`));
  await h.advanceTo(60_000);
  assert.equal(h.last().state, "success");
  assert.ok((h.summaries.at(-1) ?? "").length <= 65_535);
});
