import { DurableObject } from "cloudflare:workers";
import { GateCore, type CoreConfig, type GateState, type Store } from "./core.ts";
import { GitHubApp, type Target } from "./github.ts";
import { checkDeliveries, healthy, type Health } from "./monitor.ts";
import { list } from "./settings.ts";
import { route, verifySignature } from "./webhook.ts";

export interface Env {
  SHA_GATE: DurableObjectNamespace<ShaGate>;
  HEALTH: DurableObjectNamespace<HealthStore>;
  GITHUB_APP_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  CHECK_NAME?: string;
  SETTLE_SECONDS?: string;
  TIMEOUT_SECONDS?: string;
  IGNORE_CHECKS?: string;
  EXPECT_CHECKS?: string;
  BLOCKED_ACCOUNTS?: string; // comma-separated account logins the instance ignores
}

const MAX_BODY = 25 * 1024 * 1024; // GitHub caps webhook payloads at 25 MB

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") return new Response("ok");
    if (req.method === "GET" && url.pathname === "/status") return status(env);
    if (req.method !== "POST" || url.pathname !== "/api/github/webhooks") return new Response("not found", { status: 404 });

    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("too large", { status: 413 });
    const body = await readLimited(req, MAX_BODY);
    if (!body) return new Response("too large", { status: 413 });
    if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, req.headers.get("x-hub-signature-256")))) {
      return new Response("bad signature", { status: 401 });
    }

    const event = req.headers.get("x-github-event") ?? "";
    const r = route(event, JSON.parse(new TextDecoder().decode(body)), Number(env.GITHUB_APP_ID));
    if (!r) return new Response(null, { status: 204 });
    // Kill switch for abuse or installations that cost too much.
    if (list(env.BLOCKED_ACCOUNTS).some((a) => a.toLowerCase() === r.owner.toLowerCase())) return new Response(null, { status: 204 });

    const target: Target = { installationId: r.installationId, owner: r.owner, repo: r.repo, sha: r.sha };
    const gate = env.SHA_GATE.get(env.SHA_GATE.idFromName(`${r.installationId}/${r.owner}/${r.repo}@${r.sha}`));
    if (r.kind === "track") await gate.track(target, r.reason);
    else await gate.observe(target, r.reason, r.canStart);
    return new Response(null, { status: 202 });
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(monitor(env));
  },
} satisfies ExportedHandler<Env>;

// The signature covers the whole body, so it has to be read first; stop as soon as it is too big,
// whatever Content-Length said (or did not say, for chunked requests).
async function readLimited(req: Request, max: number): Promise<ArrayBuffer | null> {
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

const healthStore = (env: Env) => env.HEALTH.get(env.HEALTH.idFromName("global"));

// Cron: redeliver failed webhooks and record the result for /status.
async function monitor(env: Env): Promise<void> {
  const store = healthStore(env);
  const prev = await store.read();
  const now = Date.now();
  let h: Health;
  try {
    h = await checkDeliveries(new GitHubApp(env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY), now, prev);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    h = { ...(prev ?? { deliveries: 0, failed: 0, redelivered: 0, gaveUp: 0, badSignature: 0, truncated: false }), checkedAt: now, ok: false, error };
  }
  if (h.error || h.failed || h.truncated) console.log(JSON.stringify({ msg: "webhook deliveries", ...h }));
  await store.write(h);
}

// Counts only, no repository names: the endpoint is public, for an external uptime monitor.
async function status(env: Env): Promise<Response> {
  const h = await healthStore(env).read();
  const ok = healthy(h, Date.now());
  const iso = (t?: number) => (t ? new Date(t).toISOString() : null);
  const body = h
    ? { status: ok ? "ok" : "degraded", ...h, error: h.error ? "GitHub API error" : undefined, checkedAt: iso(h.checkedAt), lastSuccessAt: iso(h.lastSuccessAt) }
    : { status: "unknown", detail: "no delivery check has run yet" };
  return Response.json(body, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });
}

// One instance per commit.
export class ShaGate extends DurableObject<Env> {
  private readonly core: GateCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const store: Store = {
      get: () => ctx.storage.get<GateState>("state"),
      put: (s) => ctx.storage.put("state", s),
      clear: async () => {
        await ctx.storage.deleteAlarm();
        await ctx.storage.deleteAll();
      },
      getAlarm: () => ctx.storage.getAlarm(),
      setAlarm: (at) => ctx.storage.setAlarm(at),
    };
    this.core = new GateCore(store, new GitHubApp(env.GITHUB_APP_ID, env.GITHUB_PRIVATE_KEY), config(env));
  }

  track(t: Target, reason: string): Promise<void> {
    return this.core.track(t, reason);
  }

  observe(t: Target, reason: string, canStart: boolean): Promise<void> {
    return this.core.observe(t, reason, canStart);
  }

  async alarm(): Promise<void> {
    await this.core.alarm();
  }
}

// Singleton holding the latest delivery check.
export class HealthStore extends DurableObject<Env> {
  read(): Promise<Health | undefined> {
    return this.ctx.storage.get<Health>("health");
  }

  write(h: Health): Promise<void> {
    return this.ctx.storage.put("health", h);
  }
}

function config(env: Env): CoreConfig {
  const seconds = (v: string | undefined, def: number) => (v ? Number(v) : def) * 1000;
  return {
    checkName: env.CHECK_NAME || "actions-rollcall",
    settleMs: seconds(env.SETTLE_SECONDS, 45),
    timeoutMs: seconds(env.TIMEOUT_SECONDS, 3600),
    debounceMs: 5_000,
    pollMs: 60_000,
    retentionMs: 7 * 24 * 3600_000,
    ignore: list(env.IGNORE_CHECKS),
    expect: list(env.EXPECT_CHECKS),
  };
}
