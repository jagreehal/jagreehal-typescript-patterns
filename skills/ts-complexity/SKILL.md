---
name: ts-complexity
description: "Use when a function trips Oxlint's complexity or sonarjs/cognitive-complexity rule, when gating complexity in CI on a codebase that already has complex code, or when refactoring branchy TypeScript."
---

## Two Metrics, Two Questions

| | Cyclomatic | Cognitive |
|---|---|---|
| Question | How many decisions, so roughly how much testing? | How hard is this to read and change? |
| Counts | Start at 1, +1 per decision: `if`, `&&`, `\|\|`, `??`, `?.`, ternary, default parameter, loop, `catch` | Breaks in flow, weighted by nesting depth |
| Ignores | Nesting | `?.`, `??`, defaults, runs of the same operator |
| Threshold | 10, `variant: "modified"` | 15 |
| Rule | Oxlint `complexity` | `sonarjs/cognitive-complexity` |

Gate on both. Each misses what the other catches:

- **Cyclomatic alone misses nesting.** Rewriting five guard clauses as nested `if`s keeps cyclomatic at 6 and takes cognitive from 5 to 19. Coding agents produce this shape often.
- **Cognitive alone misses new decisions.** Adding a flag as a flat list of `if`s took cyclomatic from 7 to 16 while cognitive stayed at 14: nine more cases to test, still "readable".

Use the *modified* variant: a whole `switch` costs 1, so a `switch` over a union beats an `if` ladder. *Classic* charges per `case` and scores an exhaustive 11-case `switch` at 12. A callback is its own function: moving a branch into `.map(...)` hides it from the outer score without removing it.

## Configuration

The [auto-anti-slop](https://github.com/jagreehal/auto-anti-slop) preset (see ts-oxlint) already sets both, with the cognitive rule bundled as a JS plugin:

```ts
// what auto-anti-slop 0.3.1 sets; spread its rules to change one
complexity: ['error', { max: 10, variant: 'modified' }],
'sonarjs/cognitive-complexity': ['error', 15],
'max-depth': 'error',
'max-params': ['error', { max: 3 }],
```

Rule pages with good and bad examples: [complexity](https://github.com/jagreehal/auto-anti-slop/blob/main/docs/rules/complexity.md), [cognitive-complexity](https://github.com/jagreehal/auto-anti-slop/blob/main/docs/rules/cognitive-complexity.md).

## Gating Code That Is Already Complex

Bulk suppressions (`oxlint --suppress-all`) record a **count per file and rule**. A function already over the limit can get worse indefinitely and the count still matches: only a *new* violation fails. Use them to turn the rules on, not as the only gate.

A per-function ratchet compares each function with its own score on the target branch ([AutoRatchet](https://github.com/jagreehal/autoratchet) does this for both metrics):

1. A new function must score at or under the threshold.
2. An existing function over the threshold may not get worse.
3. An existing function under the threshold may grow up to the threshold.
4. An improvement becomes the new limit. The target branch is the baseline; there is no file to edit.

Do not lower the threshold, gate on the average, or wait to fix everything first. None of them stops a hot function getting hotter.

## False Positive or Real Problem?

Ask:

1. **Where does the score come from?** High cyclomatic with cognitive near zero means flat decisions: defaults, `?.`, `??`, a `switch`.
2. **Would each decision need its own test?** Ten option defaults need one test. Ten business outcomes need ten.
3. **Do the decisions interact?** Independent lines are cheap. A condition that depends on an earlier one is the expensive kind.
4. **Is the alternative better, or only lower?** Replacing destructuring defaults with `{ ...DEFAULTS, ...options }` scores 1 and changes behaviour: `{ width: undefined }` now returns `undefined` instead of the default.

Typical false positives: an options bag with many defaults, a `?.`/`??` fallback chain (fix the type at the boundary instead, if you can), and a `switch` scored with the classic variant (fix the config).

## Overrides

```ts
// oxlint-disable-next-line complexity -- options bag: each default is one line, no logic
export function createChart({ width = 640, height = 400, /* … */ }: ChartOptions = {}): Chart {
```

- Next line only, on the function, naming the one rule that is wrong. Never file-wide.
- Always a reason that says why *this shape* is right. "Legacy" and "will fix later" are not reasons.
- Never raise the threshold for the whole repo to fit one function.
- Run Oxlint with `--report-unused-disable-directives-severity=error` so stale overrides fail CI.
- An override approves today's score. A per-function ratchet keeps measuring, so the function cannot grow under it.

## Refactors That Lower the Score Honestly

Get a test that fails when behaviour changes first: values at and either side of every threshold.

| Technique | Use when | Typical effect |
|---|---|---|
| Guard clauses | Nested `if`s rule out cases before the main path | Cognitive halves; cyclomatic unchanged |
| `switch` over a union | One value tested against several constants | 7 → 3 modified; add a `never` check in `default` when cases return nothing |
| Lookup table (`Map`) | An `if` ladder maps a value to a value | 11 → 2. Use `Map` or `Object.hasOwn`: a plain object returns inherited keys like `constructor` |
| Named predicates | A compound condition needs decoding | Total barely drops; each named rule (`withinReturnWindow`) gets its own test |
| Decision table | A nested decision tree picks one outcome | 19 → 3: ordered `[key, predicate]` rules, first match wins. Give each row a string key so tools track it |
| Push uncertainty to the edge | Every access needs `?.` and `??` | Parse once at the boundary into a type that says what exists (see ts-validation) |

**Slicing is not a refactor.** Moving the second half of a function into `fooContinued()` passes every gate while adding a jump for the reader. Extract a concept a product manager would name, not page two.

## Rules

1. Keep both rules on at `error`: `complexity` (10, modified) and `sonarjs/cognitive-complexity` (15).
2. Gate per function against the target branch; a suppression count alone lets hot functions grow.
3. New functions start under both thresholds.
4. Before overriding, answer the four questions. Override with `disable-next-line`, one rule, and a real reason.
5. Never raise a repo-wide threshold for one function, and fail CI on unused disable directives.
6. Refactor behind a test that covers each threshold; prefer guard clauses, `switch` over unions, `Map` lookups, named predicates and keyed decision tables.
7. Do not slice a function in two to pass the gate, and do not refactor to please a metric if it changes behaviour.

Runnable evidence: [Cyclomatic and cognitive complexity, explained](https://github.com/jagreehal/cyclomatic-and-cognitive-complexity-explained).
