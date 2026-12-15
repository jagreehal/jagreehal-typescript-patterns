---
title: Typed Errors
description: Make failure explicit with Result types instead of throwing exceptions. Composable error handling with railway-oriented programming.
---

*Previously: [Validation at the Boundary](..//validation). We learned to guard against bad input. But what about operations that fail?*

---

Consider this function:

```typescript
async function getUser(
  args: { userId: string },
  deps: GetUserDeps
): Promise<User> {
  const user = await deps.db.findUser(args.userId);
  if (!user) throw new Error('User not found');
  return user;
}
```

What can fail here?

The signature (`Promise<User>`) suggests it always returns a user. It might throw "User not found" or a database error instead, so the type misrepresents what the function does.

You discover the truth by reading the implementation, or by deploying to production and watching it crash.

---

## The Problem With Throw

Exceptions have three problems in a `fn(args, deps)` architecture:

### 1. Throws Are Invisible

```typescript
async function processOrder(args, deps): Promise<Order> {
  const user = await deps.userService.getUser({ userId: args.userId });
  const inventory = await deps.inventory.check({ productId: args.productId });
  const payment = await deps.payments.charge({ amount: args.total });
  // ... more steps
}
```

Which of these might fail, and what errors can they produce?

You can't tell from the code. You have to chase down every function, read its implementation, and hope none of them call other functions that throw.

It's Friday afternoon and production is failing. The error log says `Error: User not found`. You search the codebase: 47 places throw that exact message. Which one is it? The stack trace points to `processOrder` line 3, but that's the `getUser` call. You need to find which *internal* path threw. You spend 20 minutes reading code before finding the culprit.

### 2. Throws Bypass Composition

We've made our functions composable, with clean deps and validated args, and exceptions break that.

```typescript
// You want a linear flow
getUser → validateUser → enrichUser → saveUser

// Reality: either errors bubble up until a big handler catches everything
// (losing granularity), or you scatter try/catch to translate exceptions
async function processUser(args, deps) {
  try {
    const user = await getUser(args, deps);
    const validated = await validateUser(user, deps);
    const enriched = await enrichUser(validated, deps);
    return await saveUser(enriched, deps);
  } catch (error) {
    // Which step failed? Was it recoverable? Who knows.
    logger.error({ err: error }, 'processUser failed');
    throw error;
  }
}
```

You end up composing error handling instead of functions.

### 3. Throws Conflate Different Failures

When `getUser` throws, what happened?

- User doesn't exist? (Expected, recoverable)
- Database connection failed? (Infrastructure, maybe retry)
- SQL syntax error? (Bug, should crash)

They're all `Error`. You inspect the message string or check `instanceof`, and hope the implementation is consistent.

Your handler catches all exceptions and returns HTTP 500. But "user not found" is a 404, not a 500. So you add string matching:

```typescript
catch (error) {
  if (error.message.includes('not found')) return res.status(404);
  if (error.message.includes('unauthorized')) return res.status(401);
  return res.status(500);
}
```

Months later, someone changes "not found" to "does not exist", and your 404s turn into 500s. String matching on error messages is fragile, but exceptions leave you no alternative.

Typed errors let you match on error types instead of message strings.

---

## Return Values Instead

Functions can communicate failure through their return type instead:

```typescript
async function getUser(
  args: { userId: string },
  deps: GetUserDeps
): Promise<Result<User, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }>> {
  //...
}
```

Now the signature tells the truth:

- Success: you get a `User`
- Failure: either `{ type: 'NOT_FOUND' }` or `{ type: 'DB_ERROR' }`

No hidden control flow, and the type system documents what can go wrong.

Months later, someone adds a new error case: `{ type: 'RATE_LIMITED' }`. The union grows to include it. Every `switch` statement that handles these errors gets a TypeScript error: "Property 'RATE_LIMITED' is not handled." You can't forget the new case, because the compiler flags every call site.

```mermaid
graph LR
    subgraph Exceptions["Exceptions: Hidden control flow"]
        E1[fn] -->|Returns value| E2[Promise User]
        E1 -->|throws Error| E3[??? caller must guess]
    end
    
    subgraph Results["Result Types: Explicit control flow"]
        R1[fn] -->|ok: true| R2[value: User]
        R1 -->|ok: false| R3[error: E]
    end
    
    style Exceptions fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style Results fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style E1 fill:#f8fafc,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style E2 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style E3 fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style R1 fill:#f8fafc,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style R2 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style R3 fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    
    linkStyle 0 stroke:#0f172a,stroke-width:3px
    linkStyle 1 stroke:#0f172a,stroke-width:3px
    linkStyle 2 stroke:#0f172a,stroke-width:3px
    linkStyle 3 stroke:#0f172a,stroke-width:3px
```

---

## The Result Type

[awaitly](https://github.com/jagreehal/awaitly) provides the `Result` type and utilities. An operation that can fail returns `AsyncResult<T, E>`, either `ok(value)` or `err(error)`:

```typescript
import { ok, err, type AsyncResult } from 'awaitly';

const divide = async (a: number, b: number): AsyncResult<number, { type: 'DIVIDE_BY_ZERO' }> =>
  b === 0 ? err({ type: 'DIVIDE_BY_ZERO' }) : ok(a / b);

const result = await divide(10, 2);

if (result.ok) {
  result.value; // number
} else {
  result.error.type; // 'DIVIDE_BY_ZERO', and TypeScript knows that's the only option
}
```

The failure is in the return type, so the compiler can see it. `catch (error: unknown)` gives you no type information; `result.error` gives you the full error type.

The shapes:

```typescript
// Result<T, E> is either success or failure
type Result<T, E> =
  | { ok: true; value: T }
  | { ok: false; error: E };

// AsyncResult<T, E> is just Promise<Result<T, E>>
type AsyncResult<T, E> = Promise<Result<T, E>>;

// UnexpectedError: run() and createWorkflow() catch anything that throws
// and return it as an UnexpectedError (check with isUnexpectedError()),
// so the pipeline stays typed even when something throws unexpectedly
```

Now your functions look like this:

```typescript
import { ok, err, type AsyncResult } from 'awaitly';

async function getUser(
  args: { userId: string },
  deps: GetUserDeps
): AsyncResult<User, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }> {
  try {
    const user = await deps.db.findUser(args.userId);
    if (!user) return err({ type: 'NOT_FOUND' });
    return ok(user);
  } catch {
    return err({ type: 'DB_ERROR' });
  }
}
```

And using them:

```typescript
const result = await getUser({ userId: '123' }, deps);

if (!result.ok) {
  // TypeScript knows result.error is { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }
  console.log('Failed:', result.error.type);
  return;
}

// TypeScript knows result.value is User
console.log('Got user:', result.value.name);
```

No hidden throws, and the type system enforces that you handle both cases.

---

## "But That's So Verbose!"

Fair concern. Consider this:

```typescript
const userResult = await getUser({ userId }, deps);
if (!userResult.ok) return userResult;

const postsResult = await getPosts({ userId: userResult.value.id }, deps);
if (!postsResult.ok) return postsResult;

const enrichedResult = await enrichUser({ user: userResult.value, posts: postsResult.value }, deps);
if (!enrichedResult.ok) return enrichedResult;

return ok({ user: enrichedResult.value });
```

Every step requires checking `.ok` and early returning on error. This is the "if err != nil" problem from Go.

awaitly composes these checks away.

---

## Composing Results

[awaitly](https://github.com/jagreehal/awaitly) gives you workflow-style composition that reads like regular async code.

### `run()`: the default for multi-step flows

Checking `result.ok` after every call gets tedious fast. `run()` does it for you.

Pass your operations as the first argument. You get back an object with the same keys, and calling one gives you the unwrapped value:

```typescript
import { run, ok, err, type AsyncResult } from 'awaitly';

type User = { id: string; name: string };
type Order = { id: number; total: number };

const getUser = async (id: string): AsyncResult<User, { type: 'NOT_FOUND' }> =>
  id === '1' ? ok({ id: '1', name: 'Alice' }) : err({ type: 'NOT_FOUND' });

const getOrders = async (userId: string): AsyncResult<Order[], { type: 'FETCH_ERROR' }> =>
  ok([{ id: 1, total: 99.99 }]);

const result = await run({ getUser, getOrders }, async (s) => {
  const user = await s.getUser('1');         // User, not Result<User, ...>
  const orders = await s.getOrders(user.id); // Order[], not Result<Order[], ...>
  return { user, orders };
}, { workflowName: 'loadUserOrders' });
// result.error: { type: 'NOT_FOUND' } | { type: 'FETCH_ERROR' } | UnexpectedError
```

No manual `if (!result.ok)` checks, and no hand-written error union: TypeScript infers it from the functions you passed. Each call:

- Unwraps the Result if it's `ok`, giving you the value
- Short-circuits the whole flow if it's an error

Functions following the `fn(args, deps)` pattern bind their deps where you pass them in:

```typescript
const result = await run(
  {
    getUser: (userId: string) => getUser({ userId }, deps),
    getPosts: (userId: string) => getPosts({ userId }, deps),
  },
  async (s) => {
    const user = await s.getUser(userId);
    const posts = await s.getPosts(user.id);
    return { user, posts };
  },
  { workflowName: 'loadUserPosts' }
);
```

This is called "railway-oriented programming". Your data travels along the happy track, and errors switch to the error track.

```mermaid
graph LR
    subgraph Happy["HAPPY PATH (ok track)"]
        H1[getUser<br/>ok] --> H2[getPosts<br/>ok]
        H2 --> H3[enrichUser<br/>ok]
        H3 --> H4[return<br/>user]
    end

    subgraph Error["ERROR PATH (err track)"]
        E1[getUser] -->|NOT_FOUND<br/>switches track| E2[err NOT_FOUND]
    end

    style Happy fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style Error fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style H1 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style H2 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style H3 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style H4 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style E1 fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style E2 fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a

    linkStyle 0 stroke:#0f172a,stroke-width:3px
    linkStyle 1 stroke:#0f172a,stroke-width:3px
    linkStyle 2 stroke:#0f172a,stroke-width:3px
    linkStyle 3 stroke:#0f172a,stroke-width:3px
```

### `createWorkflow()`: reusable flows with production machinery

When a flow becomes a reusable unit, name it with `createWorkflow()`. It is `run(deps, fn)` plus step caching, save & resume, and events. The same bound steps object is there as `steps`:

```typescript
import { createWorkflow } from 'awaitly';

// Declare dependencies → error union computed automatically
const loadUserData = createWorkflow('loadUserData', { getUser, getPosts, enrichUser });

const result = await loadUserData.run(async ({ steps }) => {
  const user = await steps.getUser(userId);
  const posts = await steps.getPosts(user.id);
  const enriched = await steps.enrichUser(user, posts);
  return { user: enriched };
});

// result: Result<{ user: EnrichedUser }, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' } | { type: 'FETCH_ERROR' } | { type: 'ENRICHMENT_FAILED' } | UnexpectedError>
```

Workflows aren't callable: always go through `.run()`.

### The explicit form: `step('id', () => fn())`

When you need per-step options (retries, timeouts, cache keys) or the deps are dynamic, use `step`. It takes a string ID first and a thunk, so it controls when the call runs:

```typescript
import { run, type Errors } from 'awaitly';

type AllErrors = Errors<[typeof getUser, typeof getPosts]>;

const result = await run<{ user: User; posts: Post[] }, AllErrors>(async ({ step }) => {
  const user = await step('getUser', () => getUser({ userId }, deps));
  const posts = await step('getPosts', () => getPosts({ userId: user.id }, deps));
  return { user, posts };
});
```

`step` is also available alongside the bound steps: `run(deps, async (s, { step }) => ...)` and `workflow.run(async ({ steps, step }) => ...)`.

**When to use which:**

| Approach | Use when |
| --- | --- |
| `run(deps, fn)` | Default. Errors inferred, steps auto-bound |
| `createWorkflow('name', deps)` | Reusable or production flows: caching, resume, retries, events |
| `run<T, Errors<[...]>>(fn)` with `step('id', ...)` | Dynamic deps, with the error union derived from your functions |

Avoid bare `run(fn)` with no deps and no type parameters: the compiler has nothing to infer from, so `result.error` is typed as `UnexpectedError` alone.

---

## Handling Throwing Code

`JSON.parse` and many third-party libraries throw.

You've built a system of Results, but you still call code that throws: built-in functions, npm packages, legacy code. You need a **bridge** from exceptions into Results.

`step.try()` is that bridge:

```typescript
import { createWorkflow } from 'awaitly';

// Errors introduced by step.try (not by a dep) are declared with `errors`
const workflow = createWorkflow('loadUserConfig', { getUser }, {
  errors: ['INVALID_CONFIG'],
});

const result = await workflow.run(async ({ steps, step }) => {
  // Result-returning function: use the bound step
  const user = await steps.getUser(userId);

  // Throwing function: use step.try() with error mapping
  const config = await step.try('parseConfig', () => JSON.parse(user.configJson), {
    error: { type: 'INVALID_CONFIG' },
  });

  return { user, config };
});
// result.error: { type: 'NOT_FOUND' } | { type: 'DB_ERROR' } | { type: 'INVALID_CONFIG' } | UnexpectedError
```

The difference:

- `steps.x()` / `step()` are for functions that already return `Result<T, E>` (your code)
- `step.try()` is for functions that throw (their code)

`step.try()` catches exceptions, maps them to your error type, and converts them to Results. Throwing code enters your Result pipeline through it. The required `error` parameter makes you decide how to categorize each failure; make the category specific enough to keep useful information.

**Connection to TypeScript Config:** `JSON.parse` returns `any` by default, which bypasses your type checking. With [@total-typescript/ts-reset](..//typescript-config), it returns `unknown` instead, forcing you to validate the result (typically with Zod). This pairs well with `step.try()`: the wrapper handles exceptions, and `ts-reset` + Zod handle type safety.

**For Result-returning functions:** Use `step.fromResult()` to preserve typed errors:

```typescript
// callProvider returns Result<Response, ProviderError>
const callProvider = async (input: string): AsyncResult<Response, ProviderError> => { ... };

const response = await step.fromResult('callProvider', () => callProvider(input), {
  onError: (e) => ({
    type: 'PROVIDER_FAILED' as const,
    provider: e.provider,  // TypeScript knows e is ProviderError
    code: e.code,
  }),
});
```

### Outside Workflows: from, fromPromise, tryAsync

Inside workflows, use `step.try()`. Outside workflows, use these standalone utilities:

```typescript
import { from, fromPromise, tryAsync } from 'awaitly';

// Wrap sync throwing code
const parsed = from(() => JSON.parse(jsonString));
// Result<unknown, unknown>: the raw thrown value

// Wrap async throwing code
const response = await fromPromise(fetch('/api/data'));
// Result<Response, unknown>: the raw rejection

// Wrap with custom error mapping
const data = await tryAsync(
  () => fetch('/api').then(r => r.json()),
  (thrown) => ({ type: 'FETCH_FAILED' as const, cause: thrown })
);
// Result<unknown, { type: 'FETCH_FAILED'; cause: unknown }>
```

---

## The Day-to-Day Toolkit

You've got `run()` for composition and `step.try()` for bridging throws. The remaining helpers teams reach for:

### 1. `match()`: handle at boundaries

Pattern match on ok/err without manual if-checks:

```typescript
import { match } from 'awaitly';

const message = match(result, {
  ok: (user) => `Hello, ${user.name}!`,
  err: (error) => `Failed: ${error}`,
});
```

For TaggedErrors, use `TaggedError.match()` for exhaustive handling (covered in [TaggedError Classes](#taggederror-classes-recommended)).

### 2. `mapError()`: translate errors at seams

When crossing module boundaries, translate internal errors to domain errors. The most common seams are infra → domain and domain → HTTP:

```typescript
import { mapError } from 'awaitly';

// Infra → Domain: DB errors become DependencyFailed
const domainResult = mapError(dbResult, (dbError) =>
  new DependencyFailed({ service: 'database', retryable: true, cause: dbError })
);
```

A third-party provider gets the same treatment, one step earlier: its adapter turns their error codes into yours, so nothing past it branches on a provider's vocabulary. See [Third-Party Responses Are Input Too](../validation#third-party-responses-are-input-too).

### 3. `allAsync()`: parallel fan-out

Run operations in parallel inside workflows:

```typescript
import { run, allAsync } from 'awaitly';

const result = await run<{ user: User; posts: Post[]; settings: Settings }, AllErrors>(async ({ step }) => {
  const [user, posts, settings] = await step('loadProfile', () => allAsync([
    getUser({ userId }, deps),
    getPosts({ userId }, deps),
    getSettings({ userId }, deps),
  ]));
  return { user, posts, settings };
});
```

### 4. Type helpers

Extract error types for handler signatures:

```typescript
import type { ErrorOf, Errors } from 'awaitly';

type UserError = ErrorOf<typeof getUser>;  // { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }
type AllErrors = Errors<[typeof getUser, typeof getPosts]>;
```

awaitly also provides `andThen`, `map`, and other utilities, but default to `run()` for anything multi-step.

---

## Error Types That Make Sense

Patterns for defining errors, from simplest to most powerful:

> **Default: TaggedError.** Use it for most production code: you get stack traces, pattern matching, and context. Use plain `{ type }` objects for small apps or quick prototypes where you don't need rich error information.

### Plain Tagged Objects (Simple)

```typescript
type AppError = { type: 'NOT_FOUND' } | { type: 'UNAUTHORIZED' } | { type: 'DB_ERROR' };

async function getUser(args, deps): Promise<Result<User, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }>> {
  // ...
}
```

Readable, and they work well for exhaustive switches on `error.type`. `err()` needs a `type`, so a bare string like `err('NOT_FOUND')` doesn't compile.

### Discriminated Unions (Rich)

```typescript
type AppError =
  | { type: 'NOT_FOUND'; resource: string }
  | { type: 'VALIDATION'; field: string; message: string }
  | { type: 'DB_ERROR'; query: string };
```

Use these when you need to carry extra information with the error.

### Const Objects (Runtime + Type)

```typescript
const Errors = {
  NOT_FOUND: 'NOT_FOUND',
  DB_ERROR: 'DB_ERROR',
} as const;

type AppError = { type: (typeof Errors)[keyof typeof Errors] };

// Now you can use Errors.NOT_FOUND at runtime
return err({ type: Errors.NOT_FOUND });
```

### TaggedError Classes (Recommended)

For richer errors with proper stack traces and pattern matching, [awaitly](https://github.com/jagreehal/awaitly) provides `TaggedError`:

```typescript
import { TaggedError, ok, err, type AsyncResult } from 'awaitly';

// Define error classes with typed props
class UserNotFound extends TaggedError("UserNotFound")<{
  userId: string;
}> {}

class InsufficientFunds extends TaggedError("InsufficientFunds", {
  message: (p: { required: number; available: number }) =>
    `Need ${p.required}, have ${p.available}`,
}) {}

class DependencyFailed extends TaggedError("DependencyFailed")<{
  service: string;
  retryable: boolean;
  cause?: unknown;
}> {}

// Create instances with type-safe props
const error = new UserNotFound({ userId: "123" });
error.type;    // "UserNotFound"
error.userId;  // "123"
error.message; // "UserNotFound"

// They're real Error instances
error instanceof Error; // true
```

**Why TaggedError over plain objects:**

- **Real stack traces**: Unlike `{ type: 'NOT_FOUND' }`, you get proper debugging
- **Automatic discrimination**: The `type` property enables exhaustive matching
- **Custom messages**: Define message templates from props
- **Error chaining**: Pass `cause` to preserve the original error
- **instanceof works**: Use familiar error handling patterns

`UserNotFound` above has no message template, so `error.message` is `"UserNotFound"`. That works in a `match` and fails you in a trace: the [tracing wrapper](../opentelemetry) copies `error.message` into `exception.message`, so your backend shows a bare tag with no `userId` in sight. Give each error that can reach a span a message template that names the facts, and put what an operator needs to act on (`why`, `fix`, a docs `link`) on the props.

Keep two constructions out of application code: a hand-written `_tag` on a plain object, and `switch (e.type)` with a `default` that swallows the rest. The first forges the discriminant the type system relies on. The second is the "Type Wall" below in a different form. Use the constructor and `match`/`matchPartial`, and lint for both if you can.

**Pattern matching** replaces verbose switch statements:

```typescript
type TransferError = UserNotFound | InsufficientFunds | DependencyFailed;

// Exhaustive matching - TypeScript ensures all cases handled
const message = TaggedError.match(error, {
  UserNotFound: (e) => `User ${e.userId} not found`,
  InsufficientFunds: (e) => `Need ${e.required}, have ${e.available}`,
  DependencyFailed: (e) => `${e.service} unavailable`,
});

// Partial matching with fallback
const userMessage = TaggedError.matchPartial(
  error,
  { InsufficientFunds: (e) => `Add ${e.required - e.available} more` },
  (e) => `Operation failed: ${e.message}`
);
```

**In workflows**, TaggedErrors compose:

```typescript
async function fetchUser(userId: string): AsyncResult<User, UserNotFound | DependencyFailed> {
  if (userId === "404") {
    return err(new UserNotFound({ userId }));
  }
  return ok({ id: userId, name: "Test User" });
}

async function ensureFunds(balance: Balance, amount: number): AsyncResult<Balance, InsufficientFunds> {
  return balance.available < amount
    ? err(new InsufficientFunds({ required: amount, available: balance.available }))
    : ok(balance);
}

const transfer = createWorkflow('transfer', { fetchUser, getBalance, ensureFunds });

const result = await transfer.run(async ({ steps }) => {
  const user = await steps.fetchUser(args.userId);
  const balance = await steps.getBalance(user.id);
  await steps.ensureFunds(balance, args.amount);

  return { user, balance }; // return raw values; the workflow wraps them in ok()
});
// result.error: UserNotFound | DependencyFailed | InsufficientFunds | ... | UnexpectedError
```

**API handlers** stay short with pattern matching:

```typescript
if (!result.ok) {
  return TaggedError.match(result.error, {
    UserNotFound: (e) => json(404, { error: "User not found", userId: e.userId }),
    InsufficientFunds: (e) => json(400, { error: "Insufficient funds", ...e }),
    DependencyFailed: (e) => e.retryable
      ? json(503, { error: "Service unavailable", retryAfter: 30 })
      : json(500, { error: "Internal error" }),
  });
}
```

---

## Combining Errors Automatically

When composing functions, error types accumulate automatically:

```typescript
// getUser returns Result<User, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }>
// getPosts returns Result<Post[], { type: 'FETCH_ERROR' }>
// enrichUser returns Result<EnrichedUser, { type: 'ENRICHMENT_FAILED' }>

const loadUserData = createWorkflow('loadUserData', { getUser, getPosts, enrichUser });

const result = await loadUserData.run(async ({ steps }) => {
  const user = await steps.getUser(userId);
  const posts = await steps.getPosts(user.id);
  return await steps.enrichUser(user, posts);
});

// result: Result<EnrichedUser, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' } | { type: 'FETCH_ERROR' } | { type: 'ENRICHMENT_FAILED' } | UnexpectedError>
```

TypeScript collects all possible errors in the common case. The compiler helps ensure call sites handle each error type.

---

## Error Grouping at Scale

As applications grow, error unions become unwieldy:

```typescript
// This becomes a "Type Wall"
type AllErrors =
  | 'NOT_FOUND'
  | 'DB_ERROR'
  | 'DB_CONNECTION_FAILED'
  | 'DB_TIMEOUT'
  | 'FETCH_ERROR'
  | 'HTTP_TIMEOUT'
  | 'RATE_LIMITED'
  | 'CIRCUIT_OPEN'
  | 'VALIDATION_FAILED'
  // ... 20 more errors
```

Your HTTP handler's `switch` statement becomes massive, though you don't need that granularity at every layer.

**Solution: Namespace errors at boundaries.** Keep detailed errors in your core logic (for tracing), but collapse them to categories at the HTTP layer:

```typescript
// Detailed errors for tracing (internal)
type InfrastructureError =
  | { type: 'INFRA_ERROR'; cause: 'DB_CONNECTION' | 'DB_TIMEOUT' | 'HTTP_TIMEOUT' | 'RATE_LIMITED' }
  | { type: 'CIRCUIT_OPEN'; service: string };

// At the boundary, collapse to categories
function collapseToHttpError(error: DetailedError): HttpError {
  switch (error.type) {
    case 'NOT_FOUND':
      return { status: 404, message: 'Resource not found' };
    case 'VALIDATION_FAILED':
      return { status: 400, message: error.message };
    case 'INFRA_ERROR':
    case 'CIRCUIT_OPEN':
      // All infrastructure errors → 503
      // But the original error is still in your traces (Post 5)
      return { status: 503, message: 'Service temporarily unavailable' };
  }
}
```

**The principle:** Preserve detail for observability ([OpenTelemetry](..//opentelemetry) records the specific `DB_TIMEOUT`), but simplify for API consumers. Your traces show what failed; your API returns clean categories.

---

Transient failures (database connections dropping, HTTP timeouts, service hiccups) need their own treatment. [Resilience Patterns](..//resilience) covers retry and timeout patterns.

---

## When Throwing Is Still Right

"Never throw" is too strong. Throw when:

- **Invariant violation.** Programmer error, impossible state.
- **Corrupted process state.** Can't recover meaningfully.
- **Unrecoverable.** The only option is to crash.

```typescript
// Good: throw for impossible states
if (!user) throw new Error('Unreachable: user should exist after insert');

// Good: throw for corrupted state
if (balance < 0) throw new Error('Invariant violated: negative balance');
```

**Better: Use `asserts` for invariant violations.** TypeScript's `asserts` keyword provides type narrowing after the check:

```typescript
function assertUser(user: User | null): asserts user is User {
  if (!user) {
    throw new Error('Invariant violated: user must exist');
  }
}

async function updateUser(args: { userId: string; name: string }, deps: Deps) {
  const user = await deps.db.findUser(args.userId);

  // After this line, TypeScript knows user is User (not null)
  assertUser(user);

  // No null check needed - TypeScript narrowed the type
  return deps.db.update({ id: user.id, name: args.name });
}
```

**Why `asserts` over plain `throw`:**

- Type narrowing: TypeScript understands the state after the assertion
- Self-documenting: The function signature declares the invariant
- Reusable: Define assertions once, use everywhere
- IDE support: Better autocomplete and error messages

```typescript
// Common assertion patterns
function assertNonNegative(n: number): asserts n is number {
  if (n < 0) throw new Error(`Expected non-negative, got ${n}`);
}

function assertNonEmpty<T>(arr: T[]): asserts arr is [T, ...T[]] {
  if (arr.length === 0) throw new Error('Expected non-empty array');
}
```

**Rule of thumb:**

| Situation | Use |
| --------- | --- |
| Domain failure (not found, validation) | Result |
| Infrastructure failure you can recover from | Result |
| Programmer error | throw |
| Corrupted state | throw |

---

## The Layering

Your architecture now looks like this:

```mermaid
graph TD
    A[Handlers / Routes<br/>map Result to HTTP response] --> B[Business Logic<br/>createWorkflow<br/>composing Result-returning functions]
    B --> C[Core Functions<br/>fn args, deps: Result<br/>explicit success/failure]
    C --> D[Infrastructure<br/>catch exceptions, return Results]
    
    style A fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style B fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style C fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style D fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    
    linkStyle 0 stroke:#0f172a,stroke-width:3px
    linkStyle 1 stroke:#0f172a,stroke-width:3px
    linkStyle 2 stroke:#0f172a,stroke-width:3px
```

Exceptions bubble up from infrastructure, where your code catches and converts them to Results that flow through your business logic explicitly.

---

## Mapping Results to HTTP

With TaggedError, use `TaggedError.match()` for exhaustive handling:

```typescript
app.get('/users/:id', async (req, res) => {
  const result = await getUserWithPosts.run(async ({ steps }) => {
    const user = await steps.getUser(req.params.id);
    const posts = await steps.getPosts(user.id);
    return { user, posts };
  });

  if (!result.ok) {
    return TaggedError.match(result.error, {
      UserNotFound: (e) => res.status(404).json({
        error: 'User not found',
        userId: e.userId
      }),
      DbError: (e) => res.status(500).json({
        error: 'Database error',
        operation: e.operation
      }),
      FetchError: (e) => res.status(500).json({
        error: 'Fetch failed',
        resource: e.resource
      }),
      // run() and createWorkflow() add UnexpectedError for anything that threw
      UnexpectedError: () => res.status(500).json({ error: 'Internal error' }),
    });
  }

  return res.json(result.value);
});
```

**For plain `{ type }` errors**, a lookup table works:

```typescript
const errorToStatus: Record<string, number> = {
  NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  VALIDATION_FAILED: 400,
};

app.get('/users/:id', async (req, res) => {
  const result = await getUser({ userId: req.params.id }, deps);

  if (!result.ok) {
    const status = errorToStatus[result.error.type] ?? 500;
    return res.status(status).json({ error: result.error.type });
  }

  return res.json(result.value);
});
```

Your domain errors stay free of HTTP concerns, and the boundary layer owns the translation.

---

## Full Example

*Already got it? Skip to [The Rules](#the-rules).*

Using TaggedError:

```typescript
import { TaggedError, createWorkflow, ok, err, type AsyncResult } from 'awaitly';

// Define errors with context
class UserNotFound extends TaggedError('UserNotFound')<{ userId: string }> {}
class DbError extends TaggedError('DbError')<{ operation: string }> {}
class FetchError extends TaggedError('FetchError')<{ resource: string }> {}

type User = { id: string; name: string; email: string };
type Post = { id: string; title: string };

// Core functions return Results with TaggedErrors
async function getUser(
  args: { userId: string },
  deps: { db: Database }
): AsyncResult<User, UserNotFound | DbError> {
  try {
    const user = await deps.db.findUser(args.userId);
    return user ? ok(user) : err(new UserNotFound({ userId: args.userId }));
  } catch {
    return err(new DbError({ operation: 'findUser' }));
  }
}

async function getPosts(
  args: { userId: string },
  deps: { db: Database }
): AsyncResult<Post[], FetchError> {
  try {
    const posts = await deps.db.findPostsByUser(args.userId);
    return ok(posts);
  } catch {
    return err(new FetchError({ resource: 'posts' }));
  }
}

// Compose with createWorkflow, binding deps where the functions are passed in
const getUserWithPosts = createWorkflow('getUserWithPosts', {
  getUser: (userId: string) => getUser({ userId }, deps),
  getPosts: (userId: string) => getPosts({ userId }, deps),
});

// Handler: clean error handling with pattern matching
app.get('/users/:id', async (req, res) => {
  const result = await getUserWithPosts.run(async ({ steps }) => {
    const user = await steps.getUser(req.params.id);
    const posts = await steps.getPosts(user.id);
    return { user, posts };
  });

  if (!result.ok) {
    return TaggedError.match(result.error, {
      UserNotFound: (e) => res.status(404).json({ error: 'User not found', userId: e.userId }),
      DbError: (e) => res.status(500).json({ error: 'Database error', operation: e.operation }),
      FetchError: (e) => res.status(500).json({ error: 'Fetch failed', resource: e.resource }),
      UnexpectedError: () => res.status(500).json({ error: 'Internal error' }),
    });
  }

  return res.json(result.value);
});
```

**What makes this clean:**
- Errors carry context (userId, operation, resource)
- `TaggedError.match()` is exhaustive: add a new error type and TypeScript errors until you handle it
- No verbose switch statements
- Stack traces work properly for debugging

---

## The Rules

1. **Business functions return Results.** Make failure explicit in the type.
2. **Use `run(deps, fn)` for multi-step operations.** Use `createWorkflow()` when the flow becomes reusable or needs caching/resume. Give every explicit `step()` a string ID. Avoid `andThen` in application code.
3. **Use TaggedError for rich errors.** Get stack traces, pattern matching, and context.
4. **Use `step.try()` for throwing code.** Bridge exceptions into your Result pipeline.
5. **Use `TaggedError.match()` at boundaries.** Exhaustive, clean error-to-response mapping.
6. **Throw only for impossible states.** Programmer errors, corrupted state.

---

## What's Next

Your functions now declare their failures in their types, and you can compose them without manual checks.

Next come business workflows: retries, timeouts, parallelism, compensation, and rollback. If step 2 of 5 fails, how do you undo what already succeeded?

---

*Next: [Composing Workflows](..//workflows). Orchestrating multi-step operations with reliability patterns and automatic rollback.*
