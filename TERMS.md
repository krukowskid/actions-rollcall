# Terms of use: hosted rollcall

Effective: 15 December 2026

These terms cover the hosted instance of rollcall, the GitHub App
[actions-rollcall](https://github.com/apps/actions-rollcall), run by Piotr
Krukowski as a private individual. By installing the app you accept them. The
source code is licensed separately under the [Functional Source License 1.1](LICENSE.md)
(FSL-1.1-ALv2); these terms do not limit your rights under that license.

## Free beta

- The hosted instance is free and in beta. It is provided **"as is"**, with no
  warranty of any kind and no service level agreement.
- It may change, be paused or be shut down. Shutdown is announced in the
  repository's README at least 30 days in advance, except when it is needed to
  stop abuse, a security problem or costs out of proportion.
- It may be limited or turned off for a specific account, for example when its
  volume or use harms the service for others.

## Your responsibility

- When you make the `actions-rollcall` check required, merges wait for it. If the
  service is down or slow, pull requests are blocked until it recovers or until
  someone with bypass rights merges them. Keep a bypass path for emergencies
  (see the README), or run your own instance.
- You decide which checks are ignored or required, in your repository settings
  file. rollcall reports what GitHub tells it; it does not judge your checks.
- Do not use the service to attack, overload or probe it or GitHub.

## Liability

To the extent the law allows, the operator is not liable for any damage arising
from the use of, or inability to use, the hosted instance, including merges that
were blocked, delayed or allowed. Nothing in these terms excludes liability that
cannot be excluded by law.

## Data

How data is handled is described in the [privacy policy](PRIVACY.md).

## Changes

Changes to these terms are made in this file. Its Git history shows every
version. Material changes are announced in the README at least 30 days before
they take effect. Continuing to use the app after that means you accept them.

## Contact

Open an issue in [krukowskid/actions-rollcall](https://github.com/krukowskid/actions-rollcall/issues).
Report vulnerabilities as described in [SECURITY.md](SECURITY.md).
