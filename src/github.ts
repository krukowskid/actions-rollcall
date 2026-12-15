// Minimal GitHub App client on Web Crypto + fetch: runs on Cloudflare Workers and Node alike.

import type { CheckItem } from "./evaluate.ts";
import type { Delivery, DeliveryPort } from "./monitor.ts";

const API = "https://api.github.com";

// Same type under Workers and Node typings.
type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export type Target = { installationId: number; owner: string; repo: string; sha: string };

export class GitHubError extends Error {
  readonly status: number;
  readonly rateLimited: boolean;

  constructor(message: string, status: number, rateLimited: boolean) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.rateLimited = rateLimited;
  }

  // The app lost access for good: uninstalled (404), suspended or the repository removed from the
  // installation (403). Rate limits also answer 403, so those are excluded.
  get lostAccess(): boolean {
    return (this.status === 404 || this.status === 403) && !this.rateLimited;
  }
}

// What the Checks API accepts for output.summary is 65,535 characters.
export const SUMMARY_LIMIT = 65_535;

// What the gate needs from GitHub. Faked in tests.
export interface GitHubPort {
  readChecks(t: Target): Promise<CheckItem[]>;
  createGateRun(t: Target, name: string, title: string, summary: string): Promise<number>;
  updateGateRun(t: Target, id: number, state: "pending" | "success" | "failure", title: string, summary: string): Promise<void>;
  // A file from the default branch; null when it does not exist or the app may not read it.
  readFile(t: Target, path: string): Promise<string | null>;
}

export class GitHubApp implements GitHubPort, DeliveryPort {
  readonly appId: number;
  private readonly pem: string;
  private key?: Promise<SigningKey>;
  private readonly tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(appId: string | number, privateKeyPem: string) {
    this.appId = Number(appId);
    // Secrets pasted on one line keep "\n" escapes.
    this.pem = privateKeyPem.replace(/\\n/g, "\n");
  }

  async readChecks(t: Target): Promise<CheckItem[]> {
    const token = await this.installationToken(t.installationId);
    const items: CheckItem[] = [];
    type Page = { total_count: number; check_runs: { name: string; status: string; conclusion: string | null; html_url: string | null; app: { id: number } | null }[] };
    for (let page = 1; ; page++) {
      const data = await this.request<Page>("GET", `/repos/${t.owner}/${t.repo}/commits/${t.sha}/check-runs?filter=latest&per_page=100&page=${page}`, token);
      for (const cr of data.check_runs) {
        if (cr.app?.id === this.appId) continue; // our own gate
        items.push({ name: cr.name, status: cr.status, conclusion: cr.conclusion, url: cr.html_url });
      }
      if (data.check_runs.length < 100 || page * 100 >= data.total_count) break;
    }

    // Workflows waiting for a maintainer to approve them (e.g. a first-time contributor's fork) have
    // no check runs yet, only a suite that concluded "action_required". Without this, such a commit
    // would look like one where nothing ran.
    type Suites = { total_count: number; check_suites: { conclusion: string | null; app: { id: number; name: string } | null }[] };
    for (let page = 1; ; page++) {
      const data = await this.request<Suites>("GET", `/repos/${t.owner}/${t.repo}/commits/${t.sha}/check-suites?per_page=100&page=${page}`, token);
      for (const cs of data.check_suites) {
        if (cs.conclusion !== "action_required" || cs.app?.id === this.appId) continue;
        items.push({ name: `${cs.app?.name ?? "Workflows"}: approval required`, status: "waiting", conclusion: null, url: null });
      }
      if (data.check_suites.length < 100 || page * 100 >= data.total_count) break;
    }

    type Combined = { total_count: number; statuses: { context: string; state: string; target_url: string | null }[] };
    for (let page = 1; ; page++) {
      const data = await this.request<Combined>("GET", `/repos/${t.owner}/${t.repo}/commits/${t.sha}/status?per_page=100&page=${page}`, token);
      for (const s of data.statuses) {
        const pending = s.state === "pending";
        items.push({ name: s.context, status: pending ? "pending" : "completed", conclusion: pending ? null : s.state, url: s.target_url });
      }
      if (data.statuses.length < 100 || page * 100 >= data.total_count) break;
    }
    return items;
  }

  async createGateRun(t: Target, name: string, title: string, summary: string): Promise<number> {
    const token = await this.installationToken(t.installationId);
    const res = await this.request<{ id: number }>("POST", `/repos/${t.owner}/${t.repo}/check-runs`, token, {
      name,
      head_sha: t.sha,
      status: "in_progress",
      output: { title, summary },
    });
    return res.id;
  }

  async updateGateRun(t: Target, id: number, state: "pending" | "success" | "failure", title: string, summary: string): Promise<void> {
    const token = await this.installationToken(t.installationId);
    const done = state !== "pending";
    await this.request("PATCH", `/repos/${t.owner}/${t.repo}/check-runs/${id}`, token, {
      status: done ? "completed" : "in_progress",
      ...(done ? { conclusion: state, completed_at: new Date().toISOString() } : {}),
      output: { title, summary },
    });
  }

  async readFile(t: Target, path: string): Promise<string | null> {
    const token = await this.installationToken(t.installationId);
    // No ref: the default branch. The app's "Single file" permission covers only this path.
    const res = await fetch(`${API}/repos/${t.owner}/${t.repo}/contents/${path}`, {
      headers: {
        accept: "application/vnd.github.raw+json",
        authorization: `Bearer ${token}`,
        "user-agent": "rollcall",
        "x-github-api-version": "2022-11-28",
      },
    });
    if (res.status === 403 || res.status === 404) return null;
    if (!res.ok) throw await errorFrom(res, `GET contents/${path}`);
    const text = await res.text();
    if (text.length > 64 * 1024) throw new Error(`${path} is larger than 64 KB`);
    return text;
  }

  private async installationToken(installationId: number): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const res = await this.request<{ token: string; expires_at: string }>("POST", `/app/installations/${installationId}/access_tokens`, await this.jwt());
    this.tokens.set(installationId, { token: res.token, expiresAt: Date.parse(res.expires_at) });
    return res.token;
  }

  async jwt(): Promise<string> {
    this.key ??= importPrivateKey(this.pem);
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(this.appId) }));
    const data = new TextEncoder().encode(`${header}.${payload}`);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await this.key, data);
    return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
  }

  // The app's own webhook deliveries, newest first, back to `since` (or until maxPages).
  async listDeliveries(since: number, maxPages = 20): Promise<{ deliveries: Delivery[]; truncated: boolean }> {
    const jwt = await this.jwt();
    const deliveries: Delivery[] = [];
    let path: string | undefined = "/app/hook/deliveries?per_page=100";
    for (let page = 0; path; page++) {
      if (page === maxPages) return { deliveries, truncated: true };
      const res = await this.send("GET", path, jwt);
      const data = (await res.json()) as { id: number; guid: string; delivered_at: string; status_code: number }[];
      for (const d of data) deliveries.push({ id: d.id, guid: d.guid, deliveredAt: Date.parse(d.delivered_at), statusCode: d.status_code });
      const oldest = deliveries[deliveries.length - 1];
      if (!data.length || (oldest && oldest.deliveredAt < since)) break;
      path = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]?.replace(API, "");
    }
    return { deliveries, truncated: false };
  }

  async redeliver(id: number): Promise<void> {
    await this.send("POST", `/app/hook/deliveries/${id}/attempts`, await this.jwt());
  }

  private async request<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
    return (await (await this.send(method, path, token, body)).json()) as T;
  }

  private async send(method: string, path: string, token: string, body?: unknown): Promise<Response> {
    const res = await fetch(API + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "rollcall",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw await errorFrom(res, `${method} ${path.split("?")[0]}`);
    return res;
  }
}

async function errorFrom(res: Response, what: string): Promise<GitHubError> {
  const text = (await res.text()).slice(0, 300);
  const rateLimited =
    res.status === 429 || res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(text);
  return new GitHubError(`GitHub ${what}: ${res.status} ${text}`, res.status, rateLimited);
}

// GitHub hands out PKCS#1 keys ("BEGIN RSA PRIVATE KEY"); Web Crypto only imports PKCS#8.
export async function importPrivateKey(pem: string): Promise<SigningKey> {
  const pkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const der = pemToDer(pem);
  const pkcs8 = pkcs1 ? wrapPkcs1(der) : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// PrivateKeyInfo ::= SEQUENCE { version INTEGER 0, algorithm rsaEncryption/NULL, privateKey OCTET STRING (PKCS#1) }
function wrapPkcs1(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = [0x02, 0x01, 0x00];
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(pkcs1.length), ...pkcs1];
  const body = [...version, ...algorithm, ...octets];
  return Uint8Array.from([0x30, ...derLength(body.length), ...body]);
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

function b64url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
