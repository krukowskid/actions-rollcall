<img src="assets/logo.svg" alt="" width="96" align="right">

# rollcall

One required check for your pull requests that turns green only when **every check that actually ran** on the
commit has passed.

Created by [Piotr Krukowski](https://cloudchronicles.blog). Why it exists and how it is built:
[Required Checks vs Path Filters: One Check That Waits for Whatever Actually Ran](https://cloudchronicles.blog/blog/Required-Checks-vs-Path-Filters-One-Check-That-Waits-for-Whatever-Actually-Ran/).

GitHub's required status checks are a fixed list of names. If a workflow is skipped by `paths` or `branches`
filters, its check never reports and the pull request is stuck on "Expected — Waiting for status to be reported".
rollcall takes a roll call instead: it sees which checks showed up on the commit, waits for them, and reports one
`actions-rollcall` check that you make the only required one.

- **Path filters just work.** A workflow that did not run is not waited for. A docs-only PR goes green on its own.
- **Fails fast.** A failing check turns `actions-rollcall` red within seconds, while the rest are still running.
- **No runner sits waiting.** rollcall reacts to webhooks, so no job polls the API for the length of your CI.
- **Any source.** GitHub Actions on any runner (GitHub-hosted, self-hosted, third-party), other GitHub Apps and
  commit statuses all count.
- **No access to your code.** The app reads check results and one file, its own `.github/actions-rollcall.yaml`,
  and writes its own check.

## Get started

Two ways, same code:

- **Hosted (free beta):** install [actions-rollcall](https://github.com/apps/actions-rollcall) on the repositories
  you want. Best effort, no SLA: if you need guarantees, host it yourself. By installing it you accept the
  [terms](TERMS.md); what it stores is in the [privacy policy](PRIVACY.md). Live status:
  [rollcall.cloudchronicles.blog/status](https://rollcall.cloudchronicles.blog/status).
- **Self-hosted:** your own Cloudflare Worker and GitHub App, about 10 minutes. See [Self-hosting](#self-hosting).

Then, in a branch ruleset (or branch protection), require the status check **`actions-rollcall`** with the app as its
source, so no workflow can fake it, and remove the other required checks.

If rollcall is ever down, pull requests wait for it. Let admins bypass the ruleset, or remove the requirement,
to merge in the meantime.

## How it works

1. A pull request is opened or updated: rollcall creates the `actions-rollcall` check (in progress) on the head commit.
2. Every check, job, workflow run or status event on that commit makes rollcall read all checks on it again.
3. Verdict:
   - any check failed, was cancelled or timed out → **failure**, at once;
   - anything still queued or running → **in progress**;
   - everything passed (success, neutral or skipped) → **success**, once no new check has appeared for a short
     settle window (45 s by default). Workflows register a few seconds after a push, so this keeps rollcall from
     going green before all of them have shown up.
4. Re-running a failed job, or clicking "Re-run" on the `actions-rollcall` check, re-evaluates the commit.

Each commit is a Cloudflare Durable Object with one alarm for debounce, settle window and timeout. State lives
there for a week after the last event; everything else is read from the GitHub API.

GitHub does not retry failed webhook deliveries. Every 10 minutes a cron trigger lists the app's deliveries from
the last hour and redelivers those that failed with a network error, 429 or 5xx (up to 3 attempts each). The
result is served at `/status`: HTTP 200 when healthy, 503 when a delivery was given up on, signatures do not
match (wrong webhook secret), the GitHub API failed or the cron has not run for 25 minutes. Point any uptime
monitor at it.

## Settings

Optional, per repository, in `.github/actions-rollcall.yaml` on the **default branch**. rollcall never reads it
from the pull request, so a pull request cannot change the rules it is judged by. Copy
[this repository's own file](.github/actions-rollcall.yaml) to the same path: every setting with its default,
explained, all commented out.

```yaml
ignore:                # check names that never count; "*" matches any text
  - "Codacy*"
expect:                # checks to wait for before they appear (all checks that ran count anyway)
  - "jest Tests"
settle_seconds: 45     # quiet period with no new checks before green (0-600)
timeout_seconds: 3600  # fail if checks are still running after this long (60-86400)
```

The file is read when a commit is first seen, so a change applies from the next push. Mistakes in it are shown on
the `actions-rollcall` check, and defaults apply to the invalid part.

Every check that runs on the commit must pass; you never list those. `expect` is only for checks that can show up
after everything else has finished, for example a test report posted by a separate `workflow_run` workflow:
rollcall cannot wait for a check it has not seen yet unless you name it.

Other gates that wait for every check (merge-gatekeeper, Azure SDK Check Enforcer, other rollcall instances) are
not waited for while they run, so moving to rollcall does not deadlock; their failures still count. If your gate
job has another name, add it to `ignore`.

## Compared to other approaches

| | rollcall | [merge-gatekeeper](https://github.com/upsidr/merge-gatekeeper) and similar actions | [alls-green](https://github.com/marketplace/actions/alls-green) | [Check Enforcer](https://github.com/Azure/azure-sdk-actions) | [policy-bot](https://github.com/palantir/policy-bot) |
|---|---|---|---|---|---|
| Works across workflows | ✅ | ✅ | ❌ one workflow | ✅ | ✅ |
| Nothing to list by name | ✅ | ✅ | ✅ | ✅ | ❌ |
| Commit where nothing ran | green | green | n/a | stays pending (manual override) | depends on policy |
| Reports failure early | ✅ | ✅ | ✅ | ❌ stays pending | ✅ |
| Runner time | none | a runner for the whole CI | none | a short job per event | none |
| Checks from other apps | ✅ | ✅ | ❌ | ❌ | ✅ by name |
| Hosting | hosted or Cloudflare Worker | none | none | none | your server |

## Trust model

rollcall judges the checks that run, not the workflows that should have run. For workflows triggered by
`pull_request`, GitHub uses the workflow files from the pull request's branch, so the author of a pull request
can:

- delete a failing job or workflow, or skip it with `if: false` (skipped counts as passed);
- rename a job so that it matches one of your `ignore` patterns.

Native required checks share part of this: an author can also turn a required job into `exit 0`. What they
cannot do is make a required check disappear, because it then shows as "Expected" and blocks the merge. With
rollcall a check that never appears does not block, unless you name it.

For checks that must run on every pull request:

- list them in `expect`, which brings back the "Expected" behaviour for those names;
- require review of `.github/workflows/` with CODEOWNERS;
- for security and compliance checks, use a ruleset with **Require workflows to pass before merging**, which
  runs workflows from a repository that pull request authors cannot edit.

Workflows from a fork that wait for a maintainer to approve them keep rollcall pending ("approval required") until
they are approved and have run, so such a pull request does not turn green with nothing checked.

Other gates (merge-gatekeeper, Check Enforcer, other rollcall instances) are not waited for while they run, but
their failures count, so naming a failing job like a gate does not hide it.

## Limits

- If a check appears more than the settle window after all others have finished and is not in
  `expect`, rollcall may already be green; it turns red when that check fails.
- Workflows triggered by `workflow_run` run on the default branch, so their own jobs are not part of the commit.

## Self-hosting

Requirements: a Cloudflare account (the Workers Free plan is enough to start) and Node.js 26 with Corepack,
which Node no longer bundles since version 25.

```sh
npm install --global --ignore-scripts corepack   # once; picks the pnpm version from package.json
corepack pnpm install --frozen-lockfile
corepack pnpm exec wrangler login
corepack pnpm exec wrangler deploy          # prints https://rollcall.<your-subdomain>.workers.dev
```

Create your GitHub App (one click in the browser; add `--org <org>` for an organization, `--merge-queue` if you
use merge queues):

```sh
node scripts/register-app.ts https://rollcall.<your-subdomain>.workers.dev/api/github/webhooks app.json
```

In the app's settings, under Permissions → Repository permissions → Single file, check that the path is
`.github/actions-rollcall.yaml`. Store the three secrets the script prints (`GITHUB_APP_ID`,
`GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`) with
`wrangler secret put`, delete `app.json`, and install the app on your repositories.

Instance-wide defaults live in `wrangler.jsonc` under `vars`: `CHECK_NAME`, `SETTLE_SECONDS`, `TIMEOUT_SECONDS`,
`IGNORE_CHECKS`, `EXPECT_CHECKS` (repository config files override them; ignore lists add up), and
`BLOCKED_ACCOUNTS`, a comma-separated list of accounts whose events the instance drops.

To get alerts, point an uptime monitor (UptimeRobot, Better Stack, a Cloudflare health check) at
`https://<your-worker>/status`; it returns 503 when webhook deliveries fail. `/healthz` only says that the Worker
answers.

## Development

```sh
corepack pnpm typecheck
corepack pnpm test
corepack pnpm dev        # local Worker, secrets from .dev.vars
```

## Contributing

Issues are welcome; pull requests are not accepted for now. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright 2026 Piotr Krukowski. Licensed under the [Functional Source License 1.1, Apache 2.0 future license](LICENSE.md)
(FSL-1.1-ALv2).

- **Allowed:** use, modify and self-host rollcall for any purpose, commercial ones included: in your company, for
  your own repositories, or as part of consulting work for a client.
- **Not allowed:** offering rollcall, or something substantially similar built from it, to others as a commercial
  product or service.
- **Two years after each release**, that release becomes available under the Apache License 2.0, with no
  restrictions left.

This is source-available ("fair source"), not an OSI-approved open source license until the two years pass.
