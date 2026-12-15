// Webhook signature check and routing: which commit an event is about and what to do with it.

export async function verifySignature(secret: string | undefined, body: ArrayBuffer, header: string | null): Promise<boolean> {
  if (!secret) return false; // a missing secret must not mean "anyone can sign"
  if (!header?.startsWith("sha256=")) return false;
  const hex = header.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const sig = new Uint8Array(32);
  for (let i = 0; i < 32; i++) sig[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  // subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", key, sig, body);
}

export type Route =
  | { kind: "track"; installationId: number; owner: string; repo: string; sha: string; reason: string }
  | { kind: "observe"; installationId: number; owner: string; repo: string; sha: string; reason: string; canStart: boolean };

type Payload = {
  action?: string;
  installation?: { id: number };
  repository?: { name: string; owner: { login: string } };
  pull_request?: { head: { sha: string } };
  merge_group?: { head_sha: string };
  check_run?: { head_sha: string; app?: { id: number } | null; pull_requests: unknown[] };
  check_suite?: { head_sha: string; app?: { id: number } | null };
  workflow_job?: { head_sha: string };
  workflow_run?: { head_sha: string };
  sha?: string;
};

// Decide what an event means for the gate. Returns null for events the gate ignores.
export function route(event: string, p: Payload, ownAppId: number): Route | null {
  if (!p.installation || !p.repository) return null;
  const base = { installationId: p.installation.id, owner: p.repository.owner.login, repo: p.repository.name };
  const reason = p.action ? `${event}.${p.action}` : event;

  switch (event) {
    case "pull_request":
      if (["opened", "synchronize", "reopened"].includes(p.action ?? "") && p.pull_request)
        return { kind: "track", ...base, sha: p.pull_request.head.sha, reason };
      return null;
    case "merge_group":
      if (p.action === "checks_requested" && p.merge_group) return { kind: "track", ...base, sha: p.merge_group.head_sha, reason };
      return null;
    case "check_run": {
      const cr = p.check_run;
      if (!cr) return null;
      if (cr.app?.id === ownAppId) {
        // Our own updates echo back as events: ignore them, except "Re-run" clicked on the gate.
        return p.action === "rerequested" ? { kind: "track", ...base, sha: cr.head_sha, reason } : null;
      }
      // A check on a PR commit we have not seen (opened before install, or state lost): start then.
      return { kind: "observe", ...base, sha: cr.head_sha, reason, canStart: cr.pull_requests.length > 0 };
    }
    case "check_suite": {
      const cs = p.check_suite;
      if (!cs) return null;
      if (cs.app?.id === ownAppId) return p.action === "rerequested" ? { kind: "track", ...base, sha: cs.head_sha, reason } : null;
      return { kind: "observe", ...base, sha: cs.head_sha, reason, canStart: false };
    }
    case "workflow_job":
      return p.workflow_job ? { kind: "observe", ...base, sha: p.workflow_job.head_sha, reason, canStart: false } : null;
    case "workflow_run":
      return p.workflow_run ? { kind: "observe", ...base, sha: p.workflow_run.head_sha, reason, canStart: false } : null;
    case "status":
      return p.sha ? { kind: "observe", ...base, sha: p.sha, reason, canStart: false } : null;
    default:
      return null;
  }
}
