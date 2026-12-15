---
title: "Complexity Limits"
description: "Gate cyclomatic and cognitive complexity per function, tell a false positive from a real problem, and refactor in ways that lower the score without hiding it."
---

*Use this page when a function trips a complexity rule, when you are adding complexity gates to a codebase that already has complex code, or when an agent's diff made a function harder to follow.*

Complexity rules are the one lint finding people most often suppress, raise or game. This page is about using them as a signal instead: what each score counts, how to gate code that is already over the limit, and which refactors lower a score honestly.

---

## Two Scores, Two Questions

**Cyclomatic complexity** starts at 1 and adds 1 for every point where the code can go two ways: `if`, `&&`, `||`, `??`, `?.`, a ternary, a default parameter, a loop, a `catch`. It answers "how many decisions, so roughly how much testing?".

**Cognitive complexity** charges for breaks in the flow of reading, and charges more the deeper they are nested. It ignores cheap syntax such as `?.`, `??` and defaults. It answers "how hard is this to read and change?".

Gate on both, because each misses what the other catches:

| Change | Cyclomatic | Cognitive | Caught by |
|---|---:|---:|---|
| Five guard clauses rewritten as nested `if`s | 6 → 6 | 5 → **19** | Cognitive only |
| A new flag added as a flat list of `if`s | 7 → **16** | 6 → 14 | Cyclomatic only |

The first shape is the one coding agents produce: each new condition goes one level deeper than the last.

Use the **modified** variant of cyclomatic complexity, which counts a whole `switch` as one decision. The classic variant charges per `case`, so an exhaustive `switch` over a union costs as much as the `if` ladder it replaced, and the metric stops rewarding the clearer code.

## Configuration

The [auto-anti-slop](https://github.com/jagreehal/auto-anti-slop) preset from [Enforcing Patterns with Oxlint](../lint#lint-for-discarded-evidence) already turns both on, and bundles the cognitive rule from eslint-plugin-sonarjs as a JS plugin:

```ts
// What auto-anti-slop 0.3.1 sets. Spread the preset's rules to change one.
complexity: ['error', { max: 10, variant: 'modified' }],
'sonarjs/cognitive-complexity': ['error', 15],
'max-depth': 'error',
'max-params': ['error', { max: 3 }],
```

Its rule pages show good and bad code for [complexity](https://github.com/jagreehal/auto-anti-slop/blob/main/docs/rules/complexity.md) and [cognitive complexity](https://github.com/jagreehal/auto-anti-slop/blob/main/docs/rules/cognitive-complexity.md).

## Gating Code That Is Already Complex

Turn the rules on in an existing codebase and you get hundreds of errors. Bulk suppressions (`oxlint --suppress-all`) record them so only new ones fail. But the suppressions file records a **count per file and rule**, not which function or how bad. A function already over the limit can go from 19 to 24, or to 40, and the count still matches. Only a *new* violation fails.

A per-function ratchet closes that gap by comparing each function with its own scores on the target branch. [AutoRatchet](https://github.com/jagreehal/autoratchet) applies four rules to each metric separately:

1. A new function must score at or under the threshold.
2. An existing function over the threshold may not get worse.
3. An existing function under the threshold may grow up to the threshold.
4. An improvement becomes the new limit. The target branch is the baseline, so there is no file to update.

Three fixes feel right and miss. Lowering the threshold only grows the suppressions file. Gating on the repository average lets twenty one-line helpers hide one hot function. Fixing everything before turning the rule on works for twenty files and never finishes on two thousand.

## When the Linter Is Wrong

Some decisions cost the reader nothing. Four questions tell a false positive from a real problem:

1. **Where does the score come from?** High cyclomatic with cognitive near zero means flat decisions: defaults, `?.`, `??`, a `switch`.
2. **Would each decision need its own test?** Ten option defaults need one test of the defaults. Ten business outcomes need ten tests.
3. **Do the decisions interact?** Independent lines are cheap. A condition that depends on an earlier one is the expensive kind.
4. **Is the alternative better, or only lower?** Replacing destructuring defaults with `{ ...DEFAULTS, ...options }` scores 1, and changes behaviour: a caller passing `{ width: undefined }` now gets `undefined` instead of the default.

The usual false positives are an options bag with many defaults, a `?.` and `??` fallback chain (better fixed by [parsing at the boundary](../validation) into a type that says which fields exist), and a `switch` scored with the classic variant (fix the config, not the code).

Override on the function, for the one rule that is wrong, with a reason:

```ts
// oxlint-disable-next-line complexity -- options bag: each default is one line, no logic
export function createChart({ width = 640, height = 400, /* … */ }: ChartOptions = {}): Chart {
```

- Next line only. A file-wide disable approves everything in the file, including the next function someone writes there.
- A reason says why *this shape* is right. "Legacy" and "will fix later" are not reasons.
- Never raise a threshold for the whole repo to fit one function.
- Run Oxlint with `--report-unused-disable-directives-severity=error`, so a stale override fails CI once the function is simplified.

## When the Linter Is Right

Most functions over the limit deserve a refactor. Before starting, get a test that fails if behaviour changes, with values at and either side of every threshold in the function.

| Technique | Use when | Effect |
|---|---|---|
| Guard clauses | Nested `if`s rule out cases before the main path | Cognitive drops by half or more; cyclomatic barely moves |
| A `switch` over a union | One value is compared with several constants | Modified 7 → 3. Add a `never` check in `default` when cases return nothing |
| A lookup table | An `if` ladder maps one value to another | 11 → 2. Use a `Map` or `Object.hasOwn`: a plain object also answers `constructor` and `toString` |
| Named predicates | A compound condition needs decoding | The total barely drops, but each rule gets a domain name and its own test |
| A decision table | Nested `if`s pick one outcome from many | 19 → 3: ordered `[key, predicate]` rows, first match wins. Give each row a string key so tools can track it |
| Push uncertainty to the edge | Every access needs `?.` and `??` | Parse once at the boundary; code behind it stops guarding every field |

One move passes every gate and helps nobody: **slicing**. Moving the second half of a function into `applyDiscountContinued()` lowers both scores below the limits while every branch survives and the reader now jumps between two functions. `withinReturnWindow` is a concept a product manager would recognise; `applyDiscountContinued` is page two. No metric tells them apart. A reviewer asking "what is this function *for*?" does.

---

## Related Patterns

- [Enforcing Patterns with Oxlint](../lint) sets up the preset that runs these rules.
- [Property-Based Testing](../property-based-testing) and [Test Quality](../test-quality) check the tests that make a refactor safe.
- [AI Coding Agents](../ai-agents) explains the lint hook that hands these findings back to an agent before it finishes.
- [Cyclomatic and cognitive complexity, explained](https://github.com/jagreehal/cyclomatic-and-cognitive-complexity-explained) is the runnable version of this page, with every score reproduced.
