// Per-repository settings from .github/actions-rollcall.yaml on the default branch. Reading it from the
// pull request instead would let a PR change the rules it is judged by. Example:
//
//   ignore:              # check names never taken into account; "*" matches any text
//     - "Codacy*"
//   expect:              # checks to wait for even before they appear (all checks that ran count anyway)
//     - "jest Tests"
//   settle_seconds: 45   # quiet period with no new checks before green (0-600)
//   timeout_seconds: 3600 # fail when checks are still running after this long (60-86400)

import { parse } from "yaml";
import type { GateOptions } from "./evaluate.ts";

export const CONFIG_PATH = ".github/actions-rollcall.yaml";

export type RepoSettings = {
  ignore?: string[];
  expect?: string[];
  settleMs?: number;
  timeoutMs?: number;
};

// Other gates that wait for every check, other rollcall instances included. Two such gates would wait
// for each other forever, so rollcall does not wait for them while they run (see GateOptions.gates).
export const KNOWN_GATES = ["merge-gatekeeper", "Merge Gatekeeper", "https://aka.ms/azsdk/checkenforcer", "actions-rollcall", "rollcall"];

// Problems are reported back (and shown on the check) instead of failing the gate: defaults apply.
export function parseRepoConfig(text: string | null): { settings: RepoSettings; problems: string[] } {
  const settings: RepoSettings = {};
  const problems: string[] = [];
  if (text === null || text.trim() === "") return { settings, problems };

  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: 10 });
  } catch (err) {
    return { settings, problems: [`not valid YAML (${String(err).split("\n")[0]})`] };
  }
  if (doc === null || doc === undefined) return { settings, problems };
  if (typeof doc !== "object" || Array.isArray(doc)) return { settings, problems: ["expected a mapping of settings"] };

  const known = new Set(["ignore", "expect", "settle_seconds", "timeout_seconds"]);
  for (const [key, value] of Object.entries(doc)) {
    if (!known.has(key)) {
      problems.push(`unknown setting "${key}"`);
      continue;
    }
    if (key === "ignore" || key === "expect") {
      const names = stringList(value);
      if (names) settings[key] = names;
      else problems.push(`"${key}" must be a list of check names`);
    } else {
      const [min, max] = key === "settle_seconds" ? [0, 600] : [60, 86_400];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        problems.push(`"${key}" must be a number`);
        continue;
      }
      const ms = Math.min(max, Math.max(min, value)) * 1000;
      if (key === "settle_seconds") settings.settleMs = ms;
      else settings.timeoutMs = ms;
    }
  }
  return { settings, problems };
}

// Instance defaults, overridden per repository. Ignore lists add up; the rest replaces.
// The gate's own check runs never reach here: they are filtered out by app ID.
export function effectiveOptions(defaults: Omit<GateOptions, "gates"> & { checkName: string }, repo: RepoSettings): GateOptions {
  return {
    ignore: [...defaults.ignore, ...(repo.ignore ?? [])],
    gates: [...KNOWN_GATES, defaults.checkName],
    expect: repo.expect ?? defaults.expect,
    settleMs: repo.settleMs ?? defaults.settleMs,
    timeoutMs: repo.timeoutMs ?? defaults.timeoutMs,
  };
}

export function list(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// A YAML list of names; a single name is accepted too.
function stringList(v: unknown): string[] | undefined {
  if (typeof v === "string") return [v];
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.map(String);
  return undefined;
}
