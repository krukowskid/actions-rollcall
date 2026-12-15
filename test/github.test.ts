import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { GitHubApp, GitHubError } from "../src/github.ts";

function verifyJwt(jwt: string, publicKeyPem: string) {
  const [h, p, s] = jwt.split(".");
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKeyPem, Buffer.from(s, "base64url"));
  return { ok, payload: JSON.parse(Buffer.from(p, "base64url").toString()) };
}

for (const type of ["pkcs1", "pkcs8"] as const) {
  test(`signs a verifiable app JWT with a ${type} key`, async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type, format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const { ok, payload } = verifyJwt(await new GitHubApp(42, privateKey).jwt(), publicKey);
    assert.ok(ok);
    assert.equal(payload.iss, "42");
    assert.ok(payload.exp - payload.iat <= 600, "GitHub rejects JWTs valid longer than 10 minutes");
  });
}

test("accepts a key pasted on one line with \\n escapes", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const oneLine = privateKey.trim().replace(/\n/g, "\\n");
  assert.ok(verifyJwt(await new GitHubApp(1, oneLine).jwt(), publicKey).ok);
});

// A fake GitHub API on top of fetch: responses keyed by path without query, pages by ?page=.
function fakeGitHub(routes: Record<string, (page: number) => { status?: number; body: unknown; headers?: Record<string, string> }>) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const handler = routes[url.pathname];
    if (!handler) return new Response("not found", { status: 404 });
    const r = handler(Number(url.searchParams.get("page") ?? 1));
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

const key = () => generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
const t = { installationId: 7, owner: "o", repo: "r", sha: "abc" };
const token = () => ({ body: { token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() } });

test("readChecks pages through statuses and reports workflows waiting for approval", async () => {
  const fake = fakeGitHub({
    "/app/installations/7/access_tokens": token,
    "/repos/o/r/commits/abc/check-runs": () => ({ body: { total_count: 1, check_runs: [{ name: "lint", status: "completed", conclusion: "success", html_url: null, app: { id: 1 } }] } }),
    "/repos/o/r/commits/abc/check-suites": () => ({
      body: {
        total_count: 3,
        check_suites: [
          { conclusion: "action_required", app: { id: 15368, name: "GitHub Actions" } },
          { conclusion: null, app: { id: 99, name: "Some app" } }, // auto-created, empty: not a check
          { conclusion: "action_required", app: { id: 42, name: "rollcall itself" } },
        ],
      },
    }),
    "/repos/o/r/commits/abc/status": (page) => ({
      body: {
        total_count: 150,
        statuses: Array.from({ length: page === 1 ? 100 : 50 }, (_, i) => ({ context: `ctx-${page}-${i}`, state: page === 2 && i === 49 ? "failure" : "success", target_url: null })),
      },
    }),
  });
  try {
    const items = await new GitHubApp(42, key()).readChecks(t);
    assert.equal(items.filter((i) => i.name.startsWith("ctx-")).length, 150, "both pages of statuses");
    assert.ok(items.some((i) => i.name === "ctx-2-49" && i.conclusion === "failure"), "status #150 is seen");
    const approval = items.filter((i) => i.name.endsWith("approval required"));
    assert.deepEqual(approval.map((i) => [i.name, i.status]), [["GitHub Actions: approval required", "waiting"]]);
  } finally {
    fake.restore();
  }
});

test("errors carry the status, and a rate limit is not lost access", async () => {
  const cases: [number, Record<string, string>, unknown, boolean][] = [
    [404, {}, { message: "Not Found" }, true],
    [403, {}, { message: "This installation has been suspended" }, true],
    [403, { "x-ratelimit-remaining": "0" }, { message: "API rate limit exceeded" }, false],
    [429, { "retry-after": "60" }, { message: "slow down" }, false],
    [500, {}, { message: "oops" }, false],
  ];
  for (const [status, headers, body, lost] of cases) {
    const fake = fakeGitHub({ "/app/installations/7/access_tokens": () => ({ status, headers, body }) });
    try {
      await assert.rejects(new GitHubApp(42, key()).readChecks(t), (err: unknown) => {
        assert.ok(err instanceof GitHubError);
        assert.equal(err.status, status);
        assert.equal(err.lostAccess, lost, `${status} ${JSON.stringify(headers)}`);
        return true;
      });
    } finally {
      fake.restore();
    }
  }
});
