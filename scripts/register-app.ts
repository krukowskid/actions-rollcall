// Creates your own rollcall GitHub App through the manifest flow: one click in the browser.
// Usage: node scripts/register-app.ts <webhook-url> <output-file> [--org <org>] [--name <app-name>] [--merge-queue]

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { org: { type: "string" }, name: { type: "string" }, "merge-queue": { type: "boolean", default: false } },
});
const [webhookUrl, outFile] = positionals;
if (!webhookUrl || !outFile) {
  console.error("Usage: node scripts/register-app.ts <webhook-url> <output-file> [--org <org>] [--name <app-name>] [--merge-queue]");
  process.exit(1);
}

const port = 3999;
const state = randomBytes(16).toString("hex");
const mergeQueue = values["merge-queue"];
const manifest = {
  name: values.name ?? `rollcall-${randomBytes(3).toString("hex")}`,
  url: "https://github.com",
  description: "One required check that turns green only when every check that ran on the commit has passed.",
  hook_attributes: { url: webhookUrl, active: true },
  redirect_url: `http://localhost:${port}/callback`,
  public: false,
  // No access to code: rollcall reads check results and its one config file, and writes its own check.
  default_permissions: {
    checks: "write",
    statuses: "read",
    actions: "read",
    pull_requests: "read",
    metadata: "read",
    single_file: "read", // set the path to .github/actions-rollcall.yaml in the app settings afterwards
    ...(mergeQueue ? { merge_queues: "read" } : {}),
  },
  default_events: [
    "check_run",
    "check_suite",
    "pull_request",
    "status",
    "workflow_job",
    "workflow_run",
    ...(mergeQueue ? ["merge_group"] : []),
  ],
};

const target = values.org
  ? `https://github.com/organizations/${values.org}/settings/apps/new?state=${state}`
  : `https://github.com/settings/apps/new?state=${state}`;

const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const page = `<!doctype html><meta charset="utf-8"><title>Create rollcall GitHub App</title>
<form method="post" action="${html(target)}">
<input type="hidden" name="manifest" value='${html(JSON.stringify(manifest))}'>
<p>Creates GitHub App <b>${html(manifest.name)}</b> with webhook ${html(webhookUrl)}.</p>
<button type="submit">Continue on GitHub</button></form>`;

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${port}`);
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" }).end(page);
    return;
  }
  if (url.pathname !== "/callback") {
    res.writeHead(404).end();
    return;
  }
  const code = url.searchParams.get("code");
  if (!code || url.searchParams.get("state") !== state) {
    res.writeHead(400).end("Missing code or wrong state");
    return;
  }
  const r = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json" },
  });
  const data = (await r.json()) as { id: number; slug: string; html_url: string };
  if (!r.ok) {
    res.writeHead(500).end(`Conversion failed: ${JSON.stringify(data)}`);
    return;
  }
  writeFileSync(outFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  const install = `${data.html_url}/installations/new`;
  res.writeHead(200, { "content-type": "text/html" }).end(
    `<!doctype html><meta charset="utf-8"><p>App <b>${html(data.slug)}</b> created (id ${data.id}).</p>` +
      `<p>Next: <a href="${html(install)}">install it on your repositories</a>.</p>`,
  );
  console.log(`Created app ${data.slug} (id ${data.id}). Credentials: ${outFile}`);
  console.log("Store them as Worker secrets, then delete the file:");
  console.log(`  node -e "process.stdout.write(String(require('${outFile}').id))" | npx wrangler secret put GITHUB_APP_ID`);
  console.log(`  node -e "process.stdout.write(require('${outFile}').pem)" | npx wrangler secret put GITHUB_PRIVATE_KEY`);
  console.log(`  node -e "process.stdout.write(require('${outFile}').webhook_secret)" | npx wrangler secret put GITHUB_WEBHOOK_SECRET`);
  setTimeout(() => process.exit(0), 500);
}).listen(port, "127.0.0.1", () => console.log(`Open http://localhost:${port}/ in your browser`));
