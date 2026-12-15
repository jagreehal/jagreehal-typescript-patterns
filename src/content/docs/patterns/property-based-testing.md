---
title: "Property-Based Testing"
description: "State the rule instead of picking inputs, then make sure the generated inputs reach the boundaries that matter and the rules are exact enough to fail. Graded with mutation testing, with the CI cost kept in check."
---

*Use this page when you are writing property-based tests, choosing a library, or deciding whether they are worth their CI time.*

An example-based test checks the inputs you thought of. A property states a rule that must hold for every input, and a library generates hundreds of inputs to try to break it. That sounds strictly better. Graded by [mutation testing](../test-quality#coverage-is-an-attendance-register), a naive property suite can score *below* the hand-written tests it replaced. This page is about why, and what to do instead.

---

## A Property Is a Rule

```typescript
import { fc, test } from '@fast-check/vitest';

const order = fc.record({
  subtotal: fc.integer({ min: 0, max: 50_000 }), // pennies
  itemCount: fc.integer({ min: 1, max: 20 }),
  isMember: fc.boolean(),
});

test.prop([order])('shipping is free from £50, otherwise the flat fee', (o) =>
  shippingCost(o) === (o.subtotal >= 5000 ? 0 : 599),
);
```

When a property fails, the library *shrinks* the counterexample: it searches for a smaller, simpler input that still fails, so a failing £37,412 basket becomes a failing £300 one. It finds a simpler failure, not always the simplest. Runs are random, so each library takes a *seed*: the same seed with the same settings reproduces the run.

The property above restates the implementation. That is a **reference model**, the easiest kind to write and the easiest to get wrong in the same way as the code. Most useful properties describe a relationship instead:

| Kind | The rule says | Example |
|---|---|---|
| Invariant | Something is always true of the output | The discount is one of the advertised rates |
| Metamorphic | Changing the input this way changes the output that way | Membership never makes the discount worse |
| Monotonic | More input never means more (or less) output | A bigger basket never costs more to ship |
| Reference model | The output matches a simpler statement of the rule | Free from £50, otherwise £5.99 |
| Round trip | Decoding what you encoded returns the original | `parse(serialise(x))` equals `x` |
| Idempotent | Doing it twice equals doing it once | `normalise(normalise(x))` equals `normalise(x)` |

Relationships find surprises without repeating the code, but they miss exact numbers: "a bigger basket never costs more to ship" still passes if free shipping starts at £60. Use relationships for discovery, and a reference model or a few examples where the exact number is the requirement.

## Two Ways a Property Suite Misses

The [worked example](https://github.com/jagreehal/property-based-testing-explained) grades four property suites against the same 24 Stryker mutants in a pricing module, in fast-check, Hegel and Effect. Two switches: random or boundary-aware inputs, and loose or exact rules.

| Mutation score | Loose rules | Exact rules |
|---|---:|---:|
| **Random inputs** | 66.67% | 87.50% |
| **Boundary-aware inputs** | 75.00% | **100%** |

Hand-written example tests score 70.83% on the same code. All three libraries produce identical numbers.

**It never tries the input that matters.** A uniform draw from £0 to £500 has a 1 in 50,001 chance of being exactly £50.00. A 100-run suite tries it 0.2% of the time; 95% confidence needs about 150,000 runs. Measured over 1,000 seeds, each library found the £50 fault in only 1 to 4 of 1,000 runs. More runs is not the fix.

**It states the rule too loosely.** "From £100 the discount is at least 10%" accepts the 10% a broken member discount returns. Boundary-aware inputs do try a £100 member basket, and the loose rule still passes it. The right input against a vague rule still passes.

Exact rules gained more than better inputs (20.83 points against 8.33), and only both together reached 100%.

## Reaching the Boundaries

| Approach | What it gives you |
|---|---|
| Explicit examples | The boundary runs every time, guaranteed |
| Boundary-aware generators | The boundary is tried often, combined with other values |
| Broad random range | Values you did not think of |

Use all three:

```typescript
const subtotal = fc.oneof(
  fc.constantFrom(4999, 5000, 5001, 9999, 10_000, 10_001), // below, at and above each threshold
  fc.integer({ min: 0, max: 50_000 }),
);

test.prop([fc.record({ subtotal, itemCount: fc.integer({ min: 1, max: 20 }), isMember: fc.boolean() })], {
  examples: [[{ subtotal: 5000, itemCount: 1, isMember: false }]],
})('shipping is free from £50, otherwise the flat fee', (o) =>
  shippingCost(o) === (o.subtotal >= 5000 ? 0 : 599),
);
```

Test below, at and above each threshold. Only the value above catches `=== 5000` written in place of `>= 5000`.

Property-based testing does not replace boundary thinking. It rewards it: you still find the thresholds and state every rule exactly, and each rule is then checked against hundreds of orders instead of the two or three you would type.

## Choosing a Library

| Your situation | Start with |
|---|---|
| A TypeScript codebase, and you want the safe choice | [fast-check](https://fast-check.dev/) with `@fast-check/vitest` |
| Async code with possible race conditions | fast-check, for `fc.scheduler()` |
| Failures saved and replayed automatically, Hypothesis-style | [Hegel](https://github.com/hegeldev/hegel), accepting beta churn |
| A search pushed towards a goal | Hegel, for `tc.target` |
| An [Effect](https://effect.website/) codebase with Schemas already written | Effect's `Arbitrary.schema`, accepting an unstable API |

Libraries draw differently. Hegel favours small values: in the worked example only 5.9% of its subtotals were £300 or more, against about 38% for fast-check and Effect. That finds empty lists and zeros quickly and misses bugs that live at large values unless the generator asks for them. Effect's `Arbitrary.checkEffect` returns a result instead of throwing; return `false` from a failing property, because a thrown error is a defect and is not shrunk.

## What It Costs

Both techniques slow CI, and the cost multiplies: properties × runs × check time, and under Stryker, mutants × the tests that reach them × test time. With each check taking 1 ms, ten times the runs took seven times as long in Vitest and four and a half times as long under Stryker. An `--incremental` Stryker run with nothing changed still runs the whole suite once.

| When | Property tests | Mutation testing |
|---|---|---|
| Every push | 100 runs, fixed seed, explicit examples for known boundaries | [Changed files only](../ci-gates#run-mutation-testing-on-what-changed), `--incremental` |
| Nightly, or weekly if that is too slow | 1,000 runs, fresh seed | All business logic, `--force` |
| Before a release, or after an escaped bug | More runs where the risk justifies it | All business logic, `--force` |

Never combine a fresh seed with `--incremental`. Incremental mode reuses a mutant's result when its code and tests are unchanged, and it does not notice a new seed, run count or library version. Turn each failure a fresh-seed run finds into an explicit example, so it runs on every push from then on.

Keep properties pure. A property that calls the network or a real database is an integration test run a hundred times.

---

## Related Patterns

- [Test Quality](../test-quality) explains mutation testing, which grades every suite on this page.
- [CI Gates and Triage](../ci-gates) runs the mutation check on the files a PR changed.
- [Testing & Testability](../testing) makes the functions under test pure enough to call a thousand times.
