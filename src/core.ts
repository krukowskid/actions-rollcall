// The gate for one commit. Runs inside a Durable Object (one per commit), which gives it
// serialized access to its state and a single alarm used for debounce, settle window and timeout.

import { evaluate, summary, type GateOptions } from "./evaluate.ts";
import { GitHubError, SUMMARY_LIMIT, type GitHubPort, type Target } from "./github.ts";
import { CONFIG_PATH, effectiveOptions, parseRepoConfig, type RepoSettings } from "./settings.ts";

export type GateState = Target & {
  checkRunId: number;
  trackedSince: number;
  lastChangeAt: number;
  lastEventAt: number;
  signature: string;
  lastPublished?: string;
  lastState?: "pending" | "success" | "failure";
  final: boolean;
  settings?: RepoSettings; // read once per commit
  configProblems?: string[];
  failures?: number; // consecutive failed evaluations
};

export interface Store {
  get(): Promise<GateState | undefined>;
  put(s: GateState): Promise<void>;
  clear(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

export type CoreConfig = Omit<GateOptions, "gates"> & {
  checkName: string;
  debounceMs: number;
  pollMs: number;
  retentionMs: number; // forget a finished commit after this long without events
};

const MAX_BACKOFF_MS = 15 * 60_000;
const TITLE_LIMIT = 1_000;
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export class GateCore {
  private readonly store: Store;
  private readonly github: GitHubPort;
  private readonly cfg: CoreConfig;
  private readonly now: () => number;
  private readonly log: (msg: string, fields?: Record<string, unknown>) => void;

  constructor(store: Store, github: GitHubPort, cfg: CoreConfig, now: () => number = Date.now, log = defaultLog) {
    this.store = store;
    this.github = github;
    this.cfg = cfg;
    this.now = now;
    this.log = log;
  }

  // Start (or restart, on "Re-run") gating this commit with a fresh check run.
  async track(t: Target, reason: string): Promise<void> {
    const now = this.now();
    let settings: RepoSettings = {};
    let configProblems: string[] = [];
    try {
      ({ settings, problems: configProblems } = parseRepoConfig(await this.github.readFile(t, CONFIG_PATH)));
    } catch (err) {
      configProblems = [`could not be read (${String(err)})`];
    }
    if (configProblems.length > 0) this.log("config problems, defaults apply", { sha: t.sha, configProblems });
    const checkRunId = await this.github.createGateRun(t, this.cfg.checkName, "Waiting for checks to start", "Waiting for checks to start.");
    await this.store.put({ ...t, checkRunId, trackedSince: now, lastChangeAt: now, lastEventAt: now, signature: "", final: false, settings, configProblems });
    this.log("tracking", { sha: t.sha, reason, checkRunId });
    await this.wakeBy(now + this.cfg.debounceMs);
  }

  // Something changed on this commit: look again soon. Unknown commits are ignored unless the event may start tracking.
  async observe(t: Target, reason: string, canStart: boolean): Promise<void> {
    const s = await this.store.get();
    if (!s) {
      if (canStart) await this.track(t, reason);
      return;
    }
    const now = this.now();
    await this.store.put({ ...s, lastEventAt: now });
    await this.wakeBy(now + this.cfg.debounceMs);
  }

  async alarm(): Promise<void> {
    const s = await this.store.get();
    if (!s) return;
    const now = this.now();
    if (s.final && now - s.lastEventAt >= this.cfg.retentionMs) {
      await this.store.clear();
      return;
    }
    try {
      await this.evaluateOnce(s, now);
    } catch (err) {
      await this.failed(s, now, err);
    }
  }

  // Errors never loop forever: a commit the app can no longer reach is dropped at once, anything
  // else is retried with backoff until the commit's timeout has passed since its last event.
  private async failed(s: GateState, now: number, err: unknown): Promise<void> {
    const error = String(err);
    if (err instanceof GitHubError && err.lostAccess) {
      this.log("lost access, forgetting the commit", { sha: s.sha, error });
      await this.store.clear();
      return;
    }
    const giveUpAt = Math.max(s.trackedSince, s.lastEventAt) + this.cfg.timeoutMs;
    if (now >= giveUpAt) {
      this.log("giving up after repeated errors", { sha: s.sha, error });
      await this.store.clear();
      return;
    }
    const failures = (s.failures ?? 0) + 1;
    this.log("evaluation failed", { sha: s.sha, failures, error });
    await this.store.put({ ...s, failures });
    await this.wakeBy(Math.min(now + Math.min(this.cfg.pollMs * 2 ** (failures - 1), MAX_BACKOFF_MS), giveUpAt), now);
  }

  private async evaluateOnce(s: GateState, now: number): Promise<void> {
    const checks = await this.github.readChecks(s);
    const signature = checks
      .map((c) => c.name)
      .sort()
      .join("\n");
    const next: GateState = signature === s.signature ? { ...s } : { ...s, signature, lastChangeAt: now };

    const opts = effectiveOptions(this.cfg, next.settings ?? {});
    const verdict = evaluate(checks, opts, { now, trackedSince: next.trackedSince, lastChangeAt: next.lastChangeAt });
    const problems = next.configProblems ?? [];
    const warning = problems.length > 0 ? `> [!WARNING]\n> \`${CONFIG_PATH}\`: ${clip(problems.join("; "), 2_000)}. Defaults apply where it is invalid.\n\n` : "";
    const body = clip(warning + summary(verdict), SUMMARY_LIMIT);
    const title = clip(verdict.title, TITLE_LIMIT);
    const fingerprint = `${verdict.state}\n${title}\n${body}`;
    if (fingerprint !== next.lastPublished) {
      // A finished gate whose result changes (e.g. a failed job re-run on the same commit) gets a
      // fresh check run instead of re-opening a completed one.
      if (s.final && verdict.state !== s.lastState) {
        next.checkRunId = await this.github.createGateRun(next, this.cfg.checkName, title, body);
      }
      await this.publish(next, verdict.state, title, body);
      next.lastPublished = fingerprint;
      next.lastState = verdict.state;
      this.log("published", { sha: s.sha, state: verdict.state, title: verdict.title });
    }
    next.final = verdict.state !== "pending";
    next.failures = 0;
    await this.store.put(next);

    if (verdict.state === "pending") {
      const timeoutAt = next.trackedSince + opts.timeoutMs + 250;
      const nextLook = verdict.settleAt !== undefined ? verdict.settleAt + 250 : now + this.cfg.pollMs;
      await this.wakeBy(Math.min(nextLook, timeoutAt), now);
    } else {
      // Keep listening (a re-run can flip the result), then forget the commit.
      await this.wakeBy(next.lastEventAt + this.cfg.retentionMs, now);
    }
  }

  // GitHub rejects some output with 422 (too long, odd characters): publish the verdict anyway,
  // with a plain summary, rather than leaving the gate stuck in progress.
  private async publish(s: GateState, state: "pending" | "success" | "failure", title: string, body: string): Promise<void> {
    try {
      await this.github.updateGateRun(s, s.checkRunId, state, title, body);
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 422) throw err;
      this.log("summary rejected, publishing a short one", { sha: s.sha, error: String(err) });
      await this.github.updateGateRun(s, s.checkRunId, state, clip(title, 200), "GitHub rejected the full summary. See the checks list on the pull request.");
    }
  }

  // Make sure the alarm fires no later than `at`. An alarm at or before `now` is the one firing right now.
  private async wakeBy(at: number, now = this.now()): Promise<void> {
    const current = await this.store.getAlarm();
    if (current === null || current <= now || current > at) await this.store.setAlarm(at);
  }
}

function defaultLog(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ msg, ...fields }));
}
