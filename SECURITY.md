# Security

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/krukowskid/actions-rollcall/security/advisories/new),
not in public issues. I aim to reply within a week.

What rollcall can access: check runs and commit statuses (read), its own check runs (write), the single file
`.github/actions-rollcall.yaml` (read), pull request and workflow metadata (read). It has no access to any other
repository contents. The hosted instance stores, per commit, the repository name, commit SHA, check names and
timestamps for up to a week after the last event. Details: [PRIVACY.md](PRIVACY.md).
