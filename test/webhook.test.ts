import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { route, verifySignature } from "../src/webhook.ts";

const body = new TextEncoder().encode('{"zen":"hi"}');
const sign = (secret: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

test("verifies the GitHub HMAC signature", async () => {
  assert.equal(await verifySignature("s3cret", body.buffer, sign("s3cret")), true);
  assert.equal(await verifySignature("s3cret", body.buffer, sign("other")), false);
  assert.equal(await verifySignature("s3cret", body.buffer, null), false);
  assert.equal(await verifySignature("s3cret", body.buffer, "sha256=xyz"), false);
});

const base = { installation: { id: 7 }, repository: { name: "r", owner: { login: "o" } } };
const OWN = 99;

test("pull request pushes start tracking the head commit", () => {
  const r = route("pull_request", { ...base, action: "synchronize", pull_request: { head: { sha: "s1" } } }, OWN);
  assert.deepEqual(r, { kind: "track", installationId: 7, owner: "o", repo: "r", sha: "s1", reason: "pull_request.synchronize" });
  assert.equal(route("pull_request", { ...base, action: "labeled", pull_request: { head: { sha: "s1" } } }, OWN), null);
});

test("our own check runs are ignored, except a re-run request", () => {
  const own = { head_sha: "s1", app: { id: OWN }, pull_requests: [] };
  assert.equal(route("check_run", { ...base, action: "completed", check_run: own }, OWN), null);
  assert.equal(route("check_run", { ...base, action: "rerequested", check_run: own }, OWN)?.kind, "track");
});

test("other checks can start tracking only when they belong to a pull request", () => {
  const cr = (prs: unknown[]) => ({ ...base, action: "created", check_run: { head_sha: "s1", app: { id: 1 }, pull_requests: prs } });
  assert.deepEqual(route("check_run", cr([{}]), OWN), { kind: "observe", installationId: 7, owner: "o", repo: "r", sha: "s1", reason: "check_run.created", canStart: true });
  assert.equal((route("check_run", cr([]), OWN) as { canStart: boolean }).canStart, false);
});

test("job, run and status events only nudge commits already tracked", () => {
  for (const [event, extra] of [
    ["workflow_job", { workflow_job: { head_sha: "s1" } }],
    ["workflow_run", { workflow_run: { head_sha: "s1" } }],
    ["status", { sha: "s1" }],
  ] as const) {
    const r = route(event, { ...base, ...extra }, OWN);
    assert.equal(r?.kind, "observe");
    assert.equal((r as { canStart: boolean }).canStart, false);
  }
});

test("an unset webhook secret rejects every request", async () => {
  const body = new TextEncoder().encode("{}").buffer;
  assert.equal(await verifySignature("", body, "sha256=" + "0".repeat(64)), false);
  assert.equal(await verifySignature(undefined, body, "sha256=" + "0".repeat(64)), false);
});
