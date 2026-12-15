---
name: ts-opentelemetry
description: "Use when adding observability with OpenTelemetry tracing and structured logging using autotel, Pino, and canonical log lines."
---

## Overview

Add observability with the `trace()` wrapper from `autotel`, which creates OpenTelemetry spans around functions and leaves business logic untouched. Log with Pino and redaction. Correlate logs and traces through traceId/spanId, and emit one canonical log line (wide event) per request.

## Quick Setup

```typescript
import { init, trace, track, ctx } from 'autotel';

init({
  service: 'my-service',
  endpoint: process.env.OTEL_ENDPOINT,
  debug: true, // console output in dev
});
```

## trace() Wrapper Pattern

Wrap functions with `trace()` to create spans automatically. The function signature `(args, deps) => Result<T, E>` stays unchanged.

```typescript
const myFunction = trace('myFunction', async (args: MyArgs, deps: MyDeps) => {
  ctx.setAttribute('user.id', args.userId); // ambient ctx: the span trace() opened

  const result = await doWork(args, deps);

  ctx.setStatus({ code: result.ok ? 1 : 2 });
  return result;
});
```

- `ctx` is imported, not passed in deps, so span context stays out of business dependencies. `trace()` takes the plain function: a `(ctx) => async (...) => ...` factory is the `withTracing()` form, and `trace()` would return its inner function unrun
- Nested traced functions create child spans automatically (no manual context propagation)
- Tests are unchanged: when tracing is disabled, `trace()` is a no-op wrapper
- On your own `trace()` spans, map `Result.ok` to span status code 1 (OK), `Result.err` to code 2 (ERROR). awaitly's spans stay UNSET on success

## awaitly Workflows

awaitly opens its own spans for `run()`, `workflow.run()`, every `step()`, every retry attempt, and every `step.all`/`step.allSettled`/`step.race` scope. `init()` registers the provider those spans write to, so you add nothing else.

Skip `trace()` on a workflow callback or a step function. awaitly already opened that span, and the wrapper reports the same call twice.

```typescript
// Wrong: two spans for one call
const charge = trace(async (args: ChargeArgs, deps: Deps) => deps.charge(args));
await step('charge', () => charge(args, deps));

// Right: the step names the span
await step('charge', () => deps.charge(args));
```

Keep `trace()` for the functions no step calls: route handlers, cron entry points, service functions that run outside a workflow. Inside a step body, open a child span with `tracer.startActiveSpan()` when you want detail below the step.

## Structured Logging with Pino

Always use JSON fields, never string interpolation.

```typescript
import pino from 'pino';

const logger = pino({
  redact: ['password', 'apiKey', 'token', '*.secret', 'user.email'],
});

// Correct: structured
logger.info({ userId: args.userId, action: 'getUser' }, 'getUser called');

// Wrong: unstructured
logger.info(`getUser called with userId=${args.userId}`);
```

## Redaction

Redact sensitive data in both logs (Pino redact paths) and span attributes (global attribute filter).

```typescript
init({
  service: 'my-service',
  attributeRedactor: {
    keyPatterns: [/password/i, /token/i, /api_?key/i, /secret/i, /authorization/i],
  },
});
```

## Log-to-Trace Correlation

Every log line should carry `trace_id` and `span_id` so you can jump from traces to logs. Let the pino instrumentation add them; don't add them by hand.

```typescript
// instrumentation.ts, loaded before the app
init({
  service: 'my-service',
  autoInstrumentations: ['http', 'pino'],
  logs: true, // export pino records as OTLP logs
});

// logger.ts, a module singleton imported after init()
import pino from 'pino';
export const logger = pino({ redact: ['password', 'apiKey', 'token'] });

// anywhere: no logger in deps, no trace id passed around
logger.warn({ orderId: args.orderId, code }, 'Payment rejected');
```

- The logger is imported, never injected through `deps` (see ts-functions). The active span supplies the context.
- Create the logger after `init()`. pino is patched as it loads, so a logger built earlier writes lines with no trace id; autotel warns at startup.
- Without the instrumentation (an unsupported logger), read the active span with `@opentelemetry/api` and add the ids in a pino `mixin`, once, in the logger module.

## Canonical Log Lines (Wide Events)

Emit one comprehensive log per request at span end with all accumulated context. Shape it for the queries you will run later.

```typescript
init({
  service: 'checkout-api',
  canonicalLogLines: {
    enabled: true,
    rootSpansOnly: true, // one log per request
    logger, // the app's pino logger writes the wide event
  },
});
```

`canonicalLogLines.logger` is where the app logger goes. A top-level `init({ logger })` is different: it only receives autotel's own diagnostics, so don't pass the app logger there.

Accumulate context throughout the request with `ctx.setAttributes()`. Use flat dot-notation keys (`user.id`, `cart.total_cents`) and high-cardinality fields for precise queries.

## Semantic Conventions

Use OpenTelemetry standard attribute names for automatic backend correlation.

| Use | Instead Of |
|-----|-----------|
| `user.id` | `userId`, `user_id` |
| `http.request.method` | `method`, `httpMethod`, `http.method` (deprecated) |
| `db.system.name` | `database`, `dbType`, `db.system` (deprecated) |
| `error.type` | `errorCode` |

Custom business attributes follow `{domain}.{attribute}` convention (e.g., `order.item_count`).

## Serverless and Short-Lived Runtimes

Spans are exported in batches. A serverless function (Vercel, Lambda) can be frozen the moment its response is sent, and a batch still in memory is lost without an error. In one production run, 15 of 20 transfers reached the backend and nothing reported the other five.

- **Flush once per invocation, after the response.** Hand the flush to the platform's `waitUntil` so the response is not held up:

  ```typescript
  import { flush } from 'autotel';

  export default async function handler(request: Request) {
    const response = await app(request);
    waitUntil(flush());
    return response;
  }
  ```

- **Flush again after work that outlives the response** (a webhook answered with 200, then processed): chain `flush()` onto that promise before handing it to `waitUntil`.
- **Work after the response needs its own span and outcome log.** No request span covers it, and its failures go nowhere else.
- **Check arrival, not creation, after each deploy.** Send a few marked requests and count them in the backend (see ts-testing, Smoke Test the Deploy). A green test suite and a 200 do not mean the spans were exported.
- **Exporter configuration can fail on first use.** An OTLP protocol whose exporter package was not bundled throws when the first span is exported, on every request. Deploy a change to exporter settings, then send one request and look for it in the backend.

## Rules

1. Use structured logging: JSON fields via Pino, never string interpolation.
2. Wrap with `trace()`: observability is orthogonal to business logic (Observer pattern).
3. Use semantic conventions: standard attribute names enable automatic backend correlation.
4. Correlate logs and traces through the pino instrumentation, with the logger as a module singleton created after `init()`. Never pass a logger or trace id through deps.
5. Emit canonical log lines: one wide event per request with all context.
6. Map Result to span status on your own `trace()` spans: `ok` = code 1, `err` = code 2. awaitly leaves its spans UNSET on success, as the OpenTelemetry spec asks of libraries, and sets ERROR on failure.
7. Redact sensitive data in both Pino logs and span attributes.
8. Tests don't change: `trace()` is transparent when tracing is disabled. Don't assert on log calls; test span status, names and metric names with the trace collector only where something reads them (see ts-testing).
9. Leave awaitly alone: `run()` and `step()` open their own spans, so `trace()` on either duplicates them.
10. On serverless, flush per invocation through `waitUntil`, and again after any work that outlives the response. A frozen function drops its last batch silently.
11. Verify telemetry by arrival: after a deploy, count marked requests in the backend, not in the logs.
