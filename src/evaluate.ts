// Pure verdict logic: given every other check on a commit, decide the gate's state.

export type CheckItem = {
  name: string;
  // Checks API: queued | in_progress | completed | waiting | requested | pending
  // Commit statuses are mapped to "completed" (success/failure/error) or "pending".
  status: string;
  conclusion: string | null;
  url?: string | null;
};

export type GateOptions = {
  settleMs: number; // quiet period with no new checks before green
  timeoutMs: number; // max time the gate stays pending
  ignore: string[]; // check names never taken into account ("*" matches any text)
  // Other "all checks" gates. Not waited for while they run, since they wait for us; their result
  // still counts once they finish, so naming a failing job like a gate does not hide it.
  gates: string[];
  expect: string[]; // check names that must appear (and pass) before green, on top of everything that ran
};

export type Verdict = {
  state: "pending" | "success" | "failure";
  title: string;
  // when pending only because of the settle window: when to look again
  settleAt?: number;
  considered: CheckItem[];
};

const PASSING = new Set(["success", "neutral", "skipped"]);
const FAILING = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale", "error"]);

export function evaluate(
  checks: CheckItem[],
  opts: GateOptions,
  times: { now: number; trackedSince: number; lastChangeAt: number },
): Verdict {
  const considered = checks.filter(
    (c) => !opts.ignore.some((p) => matches(c.name, p)) && !(c.status !== "completed" && opts.gates.some((p) => matches(c.name, p))),
  );

  const failed = considered.filter((c) => c.status === "completed" && FAILING.has(c.conclusion ?? ""));
  if (failed.length > 0) {
    return { state: "failure", title: `${failed.length} check(s) failed: ${names(failed)}`, considered };
  }

  // Unknown conclusions are treated as not passing, but not as failing.
  const notDone = considered.filter((c) => c.status !== "completed" || !PASSING.has(c.conclusion ?? ""));
  const missing = opts.expect.filter((r) => !considered.some((c) => c.name === r));
  const overdue = times.now - times.trackedSince >= opts.timeoutMs;

  if (notDone.length > 0 || missing.length > 0) {
    if (overdue) {
      const parts = [];
      if (notDone.length > 0) parts.push(`still running: ${names(notDone)}`);
      if (missing.length > 0) parts.push(`never reported: ${missing.join(", ")}`);
      return { state: "failure", title: `Timed out, ${parts.join("; ")}`, considered };
    }
    if (missing.length > 0 && notDone.length === 0) {
      return { state: "pending", title: `Waiting for expected check(s): ${missing.join(", ")}`, considered };
    }
    return { state: "pending", title: `Waiting for ${notDone.length} of ${considered.length} check(s)`, considered };
  }

  // Everything known is green. Workflows show up asynchronously after a push,
  // so only go green after a quiet period in which no new check appeared.
  const settleAt = times.lastChangeAt + opts.settleMs;
  if (times.now < settleAt) {
    return {
      state: "pending",
      title: `All ${considered.length} check(s) passed, waiting for late checks`,
      settleAt,
      considered,
    };
  }

  return {
    state: "success",
    title: considered.length === 0 ? "No checks ran on this commit" : `All ${considered.length} check(s) passed`,
    considered,
  };
}

// Exact name, or a pattern where "*" stands for any text. Greedy matching with backtracking to the
// last "*" only: at most name × pattern steps, unlike a regular expression.
export function matches(name: string, pattern: string): boolean {
  if (!pattern.includes("*")) return name === pattern;
  let n = 0;
  let p = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (p < pattern.length && pattern[p] !== "*" && pattern[p] === name[n]) {
      n++;
      p++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      resume = n;
    } else if (star !== -1) {
      p = star + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

const NAME_LIMIT = 200;
const clipName = (name: string) => (name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT - 1)}…` : name);

function names(items: CheckItem[]): string {
  const list = items.slice(0, 5).map((c) => clipName(c.name));
  return items.length > 5 ? `${list.join(", ")} and ${items.length - 5} more` : list.join(", ");
}

// Markdown table for the check run summary, cut to fit GitHub's summary limit: check names and
// their number come from the pull request, so a large matrix must not make the update fail.
export function summary(v: Verdict, limit = 60_000): string {
  if (v.considered.length === 0) return "No other checks have reported on this commit.";
  const sorted = [...v.considered].sort((a, b) => {
    // Problems first, so they survive the cut.
    const rank = (c: CheckItem) => (c.status === "completed" && FAILING.has(c.conclusion ?? "") ? 0 : c.status !== "completed" ? 1 : 2);
    return rank(a) - rank(b) || a.name.localeCompare(b.name);
  });
  const lines = ["| | Check | Result |", "|---|---|---|"];
  let length = lines.join("\n").length;
  for (const [i, c] of sorted.entries()) {
    const result = c.status === "completed" ? (c.conclusion ?? "unknown") : c.status;
    const label = escape(clipName(c.name));
    const name = c.url && c.url.length <= 500 ? `[${label}](${c.url})` : label;
    const row = `| ${icon(c)} | ${name} | ${result} |`;
    const more = `| | … and ${sorted.length - i} more | |`;
    if (length + row.length + more.length + 2 > limit) {
      lines.push(more);
      break;
    }
    lines.push(row);
    length += row.length + 1;
  }
  return lines.join("\n");
}

function icon(c: CheckItem): string {
  if (c.status !== "completed") return "⏳";
  if (PASSING.has(c.conclusion ?? "")) return "✅";
  if (FAILING.has(c.conclusion ?? "")) return "❌";
  return "❔";
}

function escape(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}
