# Privacy policy: hosted rollcall

Effective: 15 December 2026

This policy covers the hosted instance of rollcall: the GitHub App
[actions-rollcall](https://github.com/apps/actions-rollcall), served from
`rollcall.cloudchronicles.blog`. It is run by Piotr Krukowski as a private
individual. If you run rollcall yourself, this policy does not apply to your
instance: you are responsible for it.

## What rollcall receives

GitHub sends webhook events from the repositories where you install the app.
The app has these permissions: read checks, commit statuses, Actions, pull
requests, metadata, and the single file `.github/actions-rollcall.yaml`. It can
write check runs. It cannot read your code, secrets, issues or any other file.

## What is stored, and for how long

For each commit that rollcall gates, it stores:

- the installation ID, the account (organization or user) login and the repository name;
- the commit SHA;
- the names, states, conclusions and links of the checks and statuses on that commit;
- timestamps of the events it received;
- the settings read from `.github/actions-rollcall.yaml`, and any problems found in that file.

This data is deleted automatically 7 days after the last event for that commit.

Other fields in webhook payloads, such as pull request titles or the login of the
person who pushed, are processed in memory to route the event and are not stored.

The Worker's logs (errors and diagnostic lines, which can include repository
names and commit SHAs) are kept by Cloudflare for up to 7 days.

The public `/status` endpoint shows only counts of webhook deliveries. It shows no
repository or account names.

## Why

To provide the service you install: compute and publish the `actions-rollcall` check on
your commits. For personal data under the GDPR, the legal basis is legitimate
interest (Article 6(1)(f)) in running the service you asked for. Nothing is sold,
shared for advertising or used to train models. There is no tracking and no
cookies.

## Who else processes it

- **Cloudflare, Inc.** hosts the service (Workers and Durable Objects). Data may
  be processed outside the EEA. Cloudflare's transfers are covered by its
  [Data Processing Addendum](https://www.cloudflare.com/cloudflare-customer-dpa/).
- **GitHub, Inc.** sends the events and holds your data under its own terms.

## Your choices and rights

- Uninstall the app, or remove repositories from the installation, to stop all
  processing. Stored data then expires within 7 days.
- You can ask for access to, or earlier deletion of, the data about your
  account. Open an issue in [krukowskid/actions-rollcall](https://github.com/krukowskid/actions-rollcall/issues)
  (do not paste anything sensitive in it) and you will be contacted privately.
- In the EU you can also complain to your data protection authority. In Poland
  that is the President of the Personal Data Protection Office (UODO).

## Changes

Changes to this policy are made in this file. Its Git history shows every
version. Material changes are announced in the repository's README at least 30
days before they take effect.
