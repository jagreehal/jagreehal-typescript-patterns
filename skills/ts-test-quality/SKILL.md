---
name: ts-test-quality
description: "Use when judging whether tests would catch a real fault: mutation testing with Stryker, property-based testing with fast-check, Hegel or Effect, boundary values, and keeping both affordable in CI."
---

## Coverage Is Not Proof

Coverage says a line ran. It never looks at an assertion: a test with no `expect` still produces coverage. Ask the question you meant instead: would a test fail if this line were wrong? Two techniques answer it from opposite sides:

| | Property-based testing | Mutation testing |
|---|---|---|
| Tests | Your code | Your tests |
| Varies | The inputs: hundreds of generated values | The code: one planted fault (a *mutant*) at a time |
| A failure means | The code breaks a stated rule; here is a simple input that shows it | No test can tell this fault from the real code |

Use them together: mutation testing grades the property suite.

## Let Lint Catch the Cheap Cases First

Some tests cannot fail by construction, and a linter finds them in milliseconds. The [auto-anti-slop](https://github.com/jagreehal/auto-anti-slop) preset (see ts-oxlint) fails the build on `expect(true).toBe(true)` (`no-tautological-assertion`), results faked only under test (`no-test-env-branch`), retries that hide flakes (`no-flake-masking`), fixed sleeps (`no-fixed-sleep`), wall-clock assertions (`no-elapsed-time-bound`) and `vi.mock` (`no-module-mocking`). Mutation testing is for what lint cannot see: assertions that run and still cannot tell right from wrong.

## Mutation Testing with Stryker

`stryker.config.json`:

```json
{
  "testRunner": "vitest",
  "plugins": ["@stryker-mutator/vitest-runner"],
  "coverageAnalysis": "perTest",
  "mutate": ["src/**/*.ts", "!src/**/*.test.ts"]
}
```

A mutant every test lets through *survived*. Each survivor names a habit:

| Survivor | Habit to change |
|---|---|
| `>=` → `>` at a threshold | You tested above and below the line, never the line itself |
| `a && b` → `a && true` | You tested each flag, never the combination |
| `-` → `+` and `toBeGreaterThan(0)` still passes | The assertion stops at the sign. Assert the number |
| `+ shipping` → `- shipping` with a basket that ships free | The input zeroed the term. Change the input |

- **Expected values come from the spec, the price list or the ticket**, never from the module under test. A test that computes its expectation by calling `shippingCost` kills mutants and still passes when the real price is wrong.
- **Some survivors are equivalent mutants**: they change the code without changing behaviour, so no test can kill them. Mark them; don't write a test that pins implementation to kill one.
- **100% means every planted fault was caught**, not that the code is correct.

## Property-Based Testing

A property is a rule that must hold for every input. The library generates inputs, and on failure *shrinks* the counterexample to a smaller, simpler one that still fails (not always the smallest).

```typescript
import { fc, test } from '@fast-check/vitest';

const order = fc.record({
  subtotal: fc.oneof(fc.constantFrom(4999, 5000, 5001), fc.integer({ min: 0, max: 50_000 })),
  itemCount: fc.integer({ min: 1, max: 20 }),
  isMember: fc.boolean(),
});

test.prop([order], { examples: [[{ subtotal: 5000, itemCount: 1, isMember: false }]] })(
  'shipping is free from £50, otherwise the flat fee',
  (o) => shippingCost(o) === (o.subtotal >= 5000 ? 0 : 599),
);
```

### Kinds of property

| Kind | The rule says |
|---|---|
| Invariant | Something is always true of the output (the discount is one of the advertised rates) |
| Metamorphic | Changing the input this way changes the output that way (membership never makes the discount worse) |
| Monotonic | More input never means more (or less) output (a bigger basket never costs more to ship) |
| Reference model | The output matches a simpler statement of the rule |
| Round trip | `decode(encode(x))` equals `x` |
| Idempotent | Doing it twice equals doing it once |

A reference model restates the code, so it can be wrong in the same way. Relationships find surprises but miss exact numbers: the monotonic shipping property still passes if free shipping starts at £60. Use relationships for discovery and a reference model or examples where the exact number is the requirement.

### Two ways a property suite fails

1. **It never tries the input that matters.** Uniform random draws from £0 to £500 try exactly £50.00 in 0.2% of 100-run suites; you need about 150,000 runs for 95%. More runs is not the fix.
2. **It states the rule too loosely.** "At least 10% from £100" accepts the 10% a broken member discount returns, even when the input is exactly £100.

Fix both. Measured with Stryker on 24 mutants: random inputs and loose rules 66.67% (below hand-written tests at 70.83%), boundary-aware inputs alone 75%, exact rules alone 87.5%, both 100%. The same in fast-check, Hegel and Effect.

### Reaching boundaries

- **Explicit examples** guarantee the boundary runs every time: fast-check `examples`, Hegel `new hegel.Hegel(body).example(...)`. Effect 4 has none (replay tokens only).
- **Boundary-aware generators** (`fc.oneof(fc.constantFrom(...), range)`) try the boundary often, in combination with other values.
- **Keep the broad range** too: it finds the boundary you did not know about.
- Use below, at and above each threshold (£49.99, £50.00, £50.01). Only "above" catches `=== 5000` written for `>= 5000`.

### Seeds

A fixed seed with the same settings reproduces a run: right for benchmarks, CI on every push and replaying a failure. It never explores anything new. Run a scheduled job with a fresh seed; turn each failure it finds into an explicit example.

### Choosing a library

| Situation | Library |
|---|---|
| Default for TypeScript | fast-check: stable, mature, `@fast-check/vitest` |
| Async race conditions | fast-check (`fc.scheduler()`) |
| Saved failures replayed automatically, Hypothesis-style | Hegel (beta) |
| Search guided towards a goal | Hegel (`tc.target`) |
| Effect codebase with Schemas | Effect `Arbitrary.schema` (unstable API) |

Hegel favours small values: only 5.9% of its draws from £0 to £500 were £300 or more, against about 38% for the others. If bugs live at large values, add them to the generator. Effect's `checkEffect` returns a result instead of throwing; return `false` from a failing property, because a thrown error is a defect and is not shrunk.

### Properties in component tests

Properties are not only for pure functions. In Vitest browser mode, render the component inside `asyncProperty`, assert, then `unmount()` before the next run; 25 runs take about a second. State rules a named example tends to miss, such as "any failed call keeps its error text hidden until opened": a named test that only checks after the click passes when the details open by default, and the property fails. Add `fast-check` to `optimizeDeps.include` in the browser config, or Vite discovers it mid-run and reloads the page.

## Cost

Property tests cost properties × runs × check time. Mutation testing costs mutants × tests per mutant × test time. Property tests under Stryker multiply both. At 1 ms per check, 10× the runs took 7× longer in Vitest and 4.5× in Stryker. An `--incremental` run with nothing changed still runs the whole suite once.

| When | Property tests | Mutation testing |
|---|---|---|
| Every push | 100 runs, fixed seed, explicit examples | Changed files only, `--incremental` |
| Nightly (weekly if too slow) | 1,000 runs, fresh seed | All business logic, `--force` |
| Before release, after an escaped bug | More runs where the risk justifies it | All business logic, `--force` |

Mutate only the files a PR changed (Stryker has no flag for it). This survives `set -euo pipefail` and skips deleted files:

```bash
changed=$(
  git diff --name-only --diff-filter=AM origin/main -- src |
  { grep -E '\.ts$' || true; } |
  { grep -vE '(\.test|\.spec)\.ts$|/__tests__/' || true; } |
  paste -sd, -
)
if [ -n "$changed" ]; then npx stryker run --incremental --mutate "$changed"; fi
```

Cache `reports/stryker-incremental.json` between runs. Incremental mode reuses a mutant's result when its code and tests are unchanged; it does not notice a new seed, run count or library version.

## Rules

1. Judge a suite by its mutation score on the changed files, not by coverage.
2. Treat a survivor on a changed line like a failing test: kill it or mark it equivalent with a reason.
3. Take expected values from the spec, never from the module under test.
4. Write properties as exact rules. "At least" and "roughly" let mutants through.
5. Prefer relationship properties (invariant, metamorphic, monotonic, round trip) over restating the implementation; pin exact numbers with a reference model or examples.
6. Give every known boundary an explicit example (below, at, above) and a boundary-aware generator; keep the broad range.
7. Fix the seed on every push; use a fresh seed only in scheduled jobs, never with `--incremental`.
8. Keep properties pure. A property that hits the network is an integration test run a hundred times.
9. On a PR, mutate only changed production files with `--incremental`; run everything with `--force` nightly or weekly.
10. If many mutants report `Timeout`, raise `timeoutMS`: a timeout counts as killed and inflates the score.

Runnable evidence: [100% test coverage is false hope](https://github.com/jagreehal/100-percent-test-coverage-is-false-hope), [Property-based testing, explained](https://github.com/jagreehal/property-based-testing-explained).
