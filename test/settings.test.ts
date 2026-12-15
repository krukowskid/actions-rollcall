import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, matches } from "../src/evaluate.ts";
import { effectiveOptions, parseRepoConfig } from "../src/settings.ts";

const defaults = { checkName: "rollcall", settleMs: 45_000, timeoutMs: 3_600_000, ignore: ["instance-wide"], expect: [] };

test("parses the config file and clamps numbers to sane ranges", () => {
  const { settings, problems } = parseRepoConfig(`
ignore:
  - "Codacy*"
  - flaky
expect: jest Tests
settle_seconds: 9999
timeout_seconds: 5
`);
  assert.deepEqual(problems, []);
  assert.deepEqual(settings, { ignore: ["Codacy*", "flaky"], expect: ["jest Tests"], settleMs: 600_000, timeoutMs: 60_000 });
});

test("a missing or empty file means defaults, without complaints", () => {
  assert.deepEqual(parseRepoConfig(null), { settings: {}, problems: [] });
  assert.deepEqual(parseRepoConfig("# nothing yet\n"), { settings: {}, problems: [] });
});

test("mistakes are reported and the valid part still applies", () => {
  const { settings, problems } = parseRepoConfig("ignore: [a]\nsettle_seconds: soon\ntimeout: 10\n");
  assert.deepEqual(settings, { ignore: ["a"] });
  assert.equal(problems.length, 2);
  assert.match(problems.join(), /settle_seconds/);
  assert.match(problems.join(), /unknown setting "timeout"/);
  assert.match(parseRepoConfig("ignore: [unclosed\n").problems[0], /not valid YAML/);
  assert.deepEqual(parseRepoConfig("- a\n- b\n").problems, ["expected a mapping of settings"]);
});

test("repository ignore lists add to instance ones; other settings replace them", () => {
  const o = effectiveOptions(defaults, { ignore: ["repo-only"], expect: ["build"], settleMs: 10_000 });
  assert.ok(o.ignore.includes("instance-wide") && o.ignore.includes("repo-only"));
  assert.deepEqual(o.expect, ["build"]);
  assert.equal(o.settleMs, 10_000);
  assert.equal(o.timeoutMs, 3_600_000);
});

test("other gates never block rollcall, so two gates cannot wait for each other", () => {
  // A self-hosted instance with its own check name next to the hosted one, and the reverse.
  const o = effectiveOptions({ ...defaults, checkName: "my-gate" }, {});
  const running = (name: string) => ({ name, status: "in_progress", conclusion: null });
  const others = ["merge-gatekeeper", "https://aka.ms/azsdk/checkenforcer", "actions-rollcall", "rollcall"];
  const v = evaluate([...others, "my-gate"].map(running), o, {
    now: 60_000,
    trackedSince: 0,
    lastChangeAt: 0,
  });
  assert.equal(v.state, "success");
});

test("ignore patterns support * and nothing else", () => {
  assert.ok(matches("Codacy Static Code Analysis", "Codacy*"));
  assert.ok(matches("build (ubuntu, 20)", "build (*)"));
  assert.ok(!matches("prebuild", "build*"));
  assert.ok(!matches("buildx", "build"));
  assert.ok(matches("a.b", "a.b") && !matches("axb", "a.b"), "dots are literal");
});

test("the example config changes nothing as shipped and parses cleanly when uncommented", async () => {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(new URL("../.github/actions-rollcall.yaml", import.meta.url), "utf8");
  assert.deepEqual(parseRepoConfig(text), { settings: {}, problems: [] });

  const uncommented = text
    .split("\n")
    .filter((l) => /^# ?( {2}- |[a-z_]+:)/.test(l))
    .map((l) => l.replace(/^# ?/, ""))
    .join("\n");
  assert.deepEqual(parseRepoConfig(uncommented), {
    settings: { ignore: ["Codacy*", "deploy-preview"], expect: ["jest Tests"], settleMs: 45_000, timeoutMs: 3_600_000 },
    problems: [],
  });
});
