# Maintenance

Repository development, validation, and release operations.

## Checks

These checks run on pushes to `main` and pull requests targeting it. A pull
request requires these checks on its current head and human review before merge.

| Check | Purpose |
| --- | --- |
| `CI` | Node 24 tests for the runtime and CodeQL policy plus actionlint v1.7.12 |
| `Runtime (linux-arm64)` | Native arm64 CLI, filesystem, Git, SQLite checks |
| `Analyze (actions)` | CodeQL analysis of GitHub Actions |
| `Analyze (javascript-typescript)` | CodeQL analysis of JavaScript/TypeScript |
| `CodeQL analysis` | Require each language's latest successful execution |

Both validation workflows check out and verify the exact source SHA. CodeQL
does not install dependencies or run project builds. Its aggregate inspects all
job attempts, retaining an earlier successful language only when that language
was not rerun. A newer failed, skipped, missing, or duplicate result blocks it.

For local validation, use Node 24 and run:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run test:skill-install
actionlint
node --test tests/codeql-policy.test.mjs
```

The CI workflow pins the Linux x64 actionlint archive and its published SHA-256.
Install the same verified v1.7.12 binary outside the source checkout. The
CodeQL policy tests use Node's built-in modules. They exercise production policy
helpers with GitHub transport fixtures and capture real logger output.

## Diagnose a run

At normal verbosity, `validation.complete` and `validation.failed` record the
source SHA, workflow SHA, run ID, attempt, and elapsed time. Language results
include the latest job ID, attempt, and conclusion. API failures include
sanitized status, request ID, and cause metadata.

```bash
gh run view <run-id> --repo markhuangai/agent-remote-dev --log
gh run view --job <job-id> --repo markhuangai/agent-remote-dev --log
```

Filter for `validation.failed` and inspect the failed language's latest job
before rerunning validation.

Helpers emit one record per decision or terminal boundary, with at most five
job identities per language. Strings over 512 characters are explicitly marked
as truncated. Credentials, headers, raw API bodies, and arbitrary PR text are
excluded. Optional DEBUG logging is not needed for diagnosis. GitHub Actions
retains logs under its existing policy; records include `GITHUB_RETENTION_DAYS`.
No additional log sink or payload artifact is created. Temporary tools live
outside the checkout; preserve workflow logs and CodeQL results as evidence.

## Task workflows and published-version tests

For audited delivery, invoke `$sdlc-plan-implementation` with the complete
approved plan. Use it and its `plan-audit`/`pr-review-loop` dependencies from
`markhuangai/agent-remote-dev-skills` at `224a5be4ddf40c6cf0a50b97885cb353e8522e2e`.
Require independent audit conformance before tests and final `automation_clean`
on the exact PR head. This repository runs full CI automatically; there is no
review-first validation request or pre-PR remote test route. Keep human review
and merge as separate gates. See the [setup instructions](setup.md#deliver-an-audited-implementation-through-a-pr).

`runner-task.yml` is the normal development entrypoint and keeps its filename for
run history and resume. Its form contains `runner` (`codex` or `claude`, default `codex`), `plan` (or new context) and
`resume-run-id`. Repository owners configure runner labels and job timeout in
`jobs.run.with`; this repository fixes them to `ubuntu-latest` and 360 minutes.
Recovery sends the recorded runner with plan/resume and reapplies the current caller YAML settings.
Both native agents, Git, SQLite, snapshot, resume, cancellation, credential-exclusion
and continuation regressions remain in the local and CI suites.

`runner-published.yml`, named **Test published remote development workflow**, is the single
maintainer test entrypoint. Its form offers `channel` (`stable` or `prerelease`),
agent runner, plan, resume ID, machine labels and timeout. Mutually exclusive jobs call literal
`@v1` and `@v1-prerelease` references. Provider checkout uses the executing job's
workflow identity, not the run's list of all declared reusable calls.

`v1` is published. Published-version smoke execution waits for both declared
channel tags, including `v1-prerelease`. Once both tags exist and the run is
authorized, select the channel and supply a test plan. For manual resume, select
the same channel and prior run ID. Recovery sends
no channel or scheduling overrides, so this maintainer form's YAML defaults apply
to automatic children. Automatic continuation remains disabled in this repository.

## Publish release

`release.yml`, named **Publish release**, is the sole release publisher. It
verifies the dispatched main source, locked build/tests and required CI/CodeQL
results, then publishes an immutable version tag and GitHub release record.
Enter a stable version such as `1.2.3` or a release candidate such as
`1.2.3-rc.0`. The `v` prefix is optional in the input and published version
tags always include it. Every release must be newer than the latest stable
release, and release candidates must also advance their major's prerelease
channel. Stable releases advance their major tag (`vN`) and `latest` and receive
GitHub's **Latest** badge. Prereleases advance `vN-prerelease` alone.

The publisher updates the applicable aliases atomically and requires each update
to move forward. For partial publication, inspect the version tag, release record,
and alias SHAs using `gh run view <run-id> --log | rg 'release\.(verify|aliases)'`.
Use the logged version and verified refs for any authorized alias repair.
It does not execute development tasks or publish custom runtime archives.
Release publication requires its own explicit authorization.
