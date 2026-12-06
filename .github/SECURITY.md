# Security policy

Report a suspected vulnerability privately to the maintainer listed in the npm registry. Use `npm view @justjoshn/opencode-pstack maintainers` to find the current contact. Include the affected versions, impact, and enough detail to reproduce it. Keep credentials and private session data out of the report.

The maintainer assesses the affected versions and exposure, then fixes, upgrades, or removes the affected dependency or feature. Confirm the remediation with the affected boundary tests and `npm run check`. For vendored dependencies, also run `npm run test:vendored` and regenerate the vendor outputs from the reviewed inputs. Do not release with an unresolved advisory unless the maintainer records an explicit, time-limited exception with its scope and rationale.

Dependabot and scheduled checks monitor npm and GitHub Actions dependencies. The vendored check audits the `watch-pr` and statechart dependency locks. GitHub repository rules control changes to `main` and release tags. GitHub's release environment and the npm Trusted Publisher control who can publish the checked tarball.
