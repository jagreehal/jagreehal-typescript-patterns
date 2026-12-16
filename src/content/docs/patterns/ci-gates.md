---
title: "CI Gates and Triage"
description: "Sort a red run into regression, stale expectation, cascade, environment, or flake before fixing anything, and gate merges only on checks the author can act on."
---

*Use this page when CI is red, or when you are deciding which checks should block a merge.*

---

## Triage a Red Run Before Fixing It

Fourteen failures is almost never fourteen problems. Before anyone opens an editor, sort the red into buckets:

| Bucket | Signal | Action |
| --- | --- | --- |
| Regression | The promise was not meant to change and the code broke it | Fix the code |
| Stale expectation | The promise was meant to change and the test wasn't updated | Fix the test, in the same PR as the behaviour change |
| Cascade | One shared fixture or seed broke and took a dozen tests with it | Fix the one cause, re-run, re-triage |
| Environment | Missing service, expired credential, wrong Node version | Fix the runner, not the code |
| Flaky | Passes and fails on the same commit | Quarantine with an owner and a date; prove the fix with `--repeat-each` |

Regression versus stale expectation is the bucket you will get wrong. The question that separates them is "was this promise supposed to change?" Flakiness is a measurement: you need several runs on the same commit, which is why a PR gate cannot decide it. And if you add a retry to turn a red test green, you have moved the race from CI to a customer.

Hold two rules. Do not fix during triage; sort first, or you will fix the easy failure and rationalise the real one. And do not go green by subtraction. Deleting a test or stripping its assertions changes behaviour, so review it as a behaviour change.

### When an Agent Fixes CI

An agent that repairs red builds on its own follows the same triage, in writing. Before it edits anything, it names the bucket for each failure in the PR description. For a regression it fixes the code. It changes an expected value only for a stale expectation, and only when the same PR changes the behaviour that test describes. It does not retry, skip, delete or loosen a test to get to green. Run [mutation testing](#run-mutation-testing-on-what-changed) on the lines it touched: a weakened assertion shows up as a survivor. A person approves the merge.

## Gate on What Someone Can Act On

If a CI gate fires on things the author cannot act on, someone disables it within a fortnight and the one useful check goes with it. Add one gate, watch it for a week, then add the next. A gate that cannot be satisfied is a bug in the gate.

Put checks the author can fix before merge on the PR gate: the suite is red, or a scenario disappeared without a matching change. Put trend checks (flakiness rate, suite duration) on a nightly run with a person on the other end, because someone has to discuss a trend before anyone acts on it.

Get two mechanical details right. Publish the run artifacts when the gate fails, or the person triaging reads a log instead of a report. And give each gate its own exit code, so a pipeline can tell "the PR gate failed" from "the release gate failed" without parsing output.

A PR gate should fire about as often as something is wrong. If one has not fired in a month, it is not protecting anything.

### Gate on the Contract

A breaking change to a public API is a decision, not an accident. Make the PR gate say so. In the [worked example](https://github.com/jagreehal/production-api-design-patterns), a check compares the OpenAPI document with the base branch and fails the PR on a breaking change, unless the PR carries a `breaking-change` label:

```yaml
- name: Breaking API changes
  # A deliberate break carries the breaking-change label, so it is a decision someone made.
  if: github.event_name == 'pull_request' && !contains(github.event.pull_request.labels.*.name, 'breaking-change')
  working-directory: apps/api
  run: pnpm exec autocatalog check . --base-ref origin/${{ github.base_ref }} --format github
```

The author can act on it either way: undo the break, or add the label and own it. The label leaves a record a reviewer can see.

That gate only works if the document is current. Generated files that are committed get a drift check: regenerate and fail if anything changed. The example checks `.env.example` against the env schema with `git diff --exit-code`, and a test fails when `contracts/openapi.json` no longer matches the routing:

```yaml
- name: .env.example matches the API's env schema
  working-directory: apps/api
  run: pnpm -s env:example && git diff --exit-code .env.example
```

## CI Starts From Nothing

Your machine has build output, caches and installs from last week. CI has a fresh checkout. That difference is the point: CI catches what your machine hides.

The worked example's first CI run failed lint with hundreds of `no-unsafe-*` errors. Lint was type-aware (oxlint with tsrs), and it ran before the core package was built. The core's `package.json` exports point at `dist/`. Locally `dist/` existed, so every import from `@catalogue/core` had types. In CI it did not, so every import typed as `error`, and every use of it was "unsafe".

The fix was ordering. Build the workspace package before anything that reads its types:

```json
// package.json (root): build the package lint reads, then lint
"check": "oxfmt --check && turbo run build --filter=@catalogue/core && oxlint && turbo run typecheck test"
```

Two habits stop this reaching CI. Order tasks by what they read: if a task reads another package's types, it runs after that package's build. And reproduce CI's state before you trust a local green: delete the build output (`dist/`, `.turbo`) and run the check again. See [Monorepo Patterns](../monorepos#turborepo-task-dependencies) for the same rule in `turbo.json`.

## Test the Artifact You Ship

Tests run against source. Production runs an image. Things break in between: a dependency left out of the production install, a migration that only works on an empty database, a process running as root. Test the image too.

The worked example's `image` job builds the Docker image and runs `scripts/image-smoke.sh` against a real Postgres 17 in Docker. Each check is a line:

```bash
check "migrations apply" 0 "$(migrate)"
check "migrations are a no-op the second time" 0 "$(migrate)"
check "/ready reaches Postgres" 200 "$(curl -s -o /dev/null -w '%{http_code}' "localhost:$PORT/ready")"
check "no token answers 401" 401 "$(curl -s -o /dev/null -w '%{http_code}' "localhost:$PORT/v1/courses")"
check "errors are Problem Details" application/problem+json \
  "$(curl -s -o /dev/null -w '%{content_type}' "localhost:$PORT/v1/courses" | cut -d';' -f1)"
check "runs as a non-root user" node "$(docker exec "${NET}-api" whoami)"
```

The script counts failures, prints the API's logs when any check fails, and exits non-zero. It is a gate the author can act on: each failure names the promise that broke.

Do the same for what sits in front. The example's `gateway` job starts the API, puts Kong in front of it, and runs `gateway/smoke.sh` from outside: unrouted paths answer 404, no token answers 401 with the same request id in the body and the header, a body over 1 MB gets 413 from Kong before Node reads it, HSTS is set, and a burst gets 429. Rules in a gateway config are code. If nothing calls them, nothing proves them. [Running in production](https://jagreehal.github.io/production-api-design-patterns/operations/running-in-production/) explains what the image and the gateway are for.

## Run Mutation Testing on What Changed

Scope a CI run to the production files a PR touched. Stryker mutates whatever `--mutate` names, so exclude the tests yourself (`.test.ts`, `.spec.ts`, `__tests__/`, or whichever conventions your repo uses) and skip the run when nothing qualifies. Under `set -euo pipefail`, a `grep` with no matches exits 1, so the script wraps the two filters to keep an empty selection from failing the job. It leaves `git diff` unwrapped: an empty diff already exits 0, and a missing base ref should fail the job rather than skip the run:

```bash
set -euo pipefail
changed=$(
  git diff --name-only --diff-filter=AM origin/main -- src |
  { grep -E '\.ts$' || true; } |
  { grep -vE '(\.test|\.spec)\.ts$|/__tests__/' || true; } |
  paste -sd, -
)
if [ -n "$changed" ]; then
  npx stryker run --mutate "$changed"
else
  echo "no production files changed, skipping mutation run"
fi
```

Treat a survivor on a changed line the way you treat a failing test. `--incremental` speeds up repeat runs by reusing `reports/stryker-incremental.json`; it only helps if you cache that file between runs, and it does not choose which files to mutate. It also reuses a mutant's result whenever the code and tests are unchanged, so it cannot tell when [property-based tests](../property-based-testing#what-it-costs) run with a new seed or more runs. Fix the seed on runs that use `--incremental`, and run with `--force` when you change either.

---

## Related Patterns

- [Test Quality](../test-quality) explains what a survivor means and how to kill one.
- [Browser Journeys](../browser-journeys) covers the parallel-safety rules that stop flakes at the source.
- [executable-stories](https://github.com/jagreehal/executable-stories) implements the triage buckets and gate exit codes above as a CLI (`check`, `goal --baseline`, `triage`, `gate-release`).
