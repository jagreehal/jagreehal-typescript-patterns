---
title: Functions + OpenTelemetry
description: Add observability to your functions without cluttering business logic. Distributed tracing with the trace() wrapper pattern.
---

*Previously: [Composition Patterns](..//composition). We learned how small pieces combine into extensible systems. But when things fail in production, how do we know what happened?*

---

Your functions have explicit deps, validated args, and honest error types.

Then you deploy to production.

A user reports "it didn't work." Your support team asks what happened. You check the logs and find nothing useful: a generic error, or a stack trace that points somewhere unhelpful.

You can't see inside your functions when they run.

---

## The Instinct: Add Logging

The obvious solution is to sprinkle logs everywhere:

```typescript
async function getUser(args: { userId: string }, deps: GetUserDeps) {
  logger.info(`getUser called with userId=${args.userId}`);
  const startTime = Date.now();

  try {
    const user = await deps.db.findUser(args.userId);

    if (!user) {
      logger.warn(`User not found: ${args.userId}`);
      return err({ type: 'NOT_FOUND' });
    }

    logger.info(`getUser succeeded in ${Date.now() - startTime}ms`);
    return ok(user);
  } catch (error) {
    logger.error(`getUser failed: ${error}`);
    return err({ type: 'DB_ERROR' });
  }
}
```

You have visibility now, and your function paid for it.

Half of it is logging. The business logic (find user, return it) is buried under observability concerns. You repeat this in every function.

### The String Interpolation Problem

The logging has a second problem:

```typescript
logger.info(`getUser called with userId=${args.userId}`);
```

This is **unstructured logging**. The userId is buried in a string. You can't query it, filter by it, or aggregate on it without parsing text.

**Structured logging** emits JSON with typed fields:

```typescript
logger.info({ userId: args.userId, action: 'getUser' }, 'getUser called');
```

Object first, constant message. `logger.info('getUser called', { userId })` looks structured, but pino drops the object in that order.

Which produces:

```json
{"level":"info","userId":"123","action":"getUser","msg":"getUser called","time":1703...}
```

Now you can filter logs by `userId`, count actions, and build dashboards.

**Why Pino?** Use [Pino](https://github.com/pinojs/pino) for structured logging. It's the fastest Node.js logger (benchmarks show 5x+ faster than Winston) and outputs JSON by default. For a complete setup guide, see [Structured Logging with Pino](https://arrangeactassert.com/posts/structured-logging-with-pino/), which covers:

- Child loggers for request context
- Log levels and when to use each
- Integration with Express/Fastify
- Pretty-printing for development vs. JSON for production

### Security: Redact Sensitive Data

Structured logging creates a new risk: accidentally logging secrets.

**The problem:** You log a user object for debugging, and your log aggregator ends up holding passwords:

```typescript
// Innocent-looking code
logger.info({ event: 'login', user: req.body });
```

```json
// 😱 What ends up in your logs (visible to anyone with log access):
{
  "level": "info",
  "event": "login",
  "user": {
    "email": "alice@example.com",
    "password": "super-secret-123",
    "apiKey": "sk-live-abc123..."
  }
}
```

**The fix:** Pino's redaction strips sensitive fields automatically. For an in-depth guide, see [Pino Redaction: A Simple Solution to Secure Logging](https://arrangeactassert.com/posts/pino-redaction-a-simple-solution-to-secure-logging-in-node-js-applications/).

```typescript
import pino from 'pino';

const logger = pino({
  redact: ['*.password', '*.apiKey', '*.token', '*.secret', 'user.email'], // 'password' alone matches only a top-level key
});

logger.info({ event: 'login', user: req.body });
```

```json
// ✅ What actually gets logged:
{
  "level": "info",
  "event": "login",
  "user": {
    "email": "[Redacted]",
    "password": "[Redacted]",
    "apiKey": "[Redacted]"
  }
}
```

Define redaction paths once, and Pino strips sensitive fields from all logs.

### Redaction in Span Attributes

Pino redaction protects logs, but sensitive data can also leak into span attributes sent to Jaeger or Honeycomb.

**The problem:** You set span attributes for debugging:

```typescript
ctx.setAttribute('user.email', user.email);
ctx.setAttribute('auth.token', req.headers.authorization);  // 😱 Token in traces!
```

```json
// What appears in your tracing backend:
{
  "span": "processRequest",
  "attributes": {
    "user.email": "alice@example.com",
    "auth.token": "Bearer eyJhbGciOiJIUzI1NiIs..."  // 😱 Visible to anyone!
  }
}
```

**The fix:** Implement a global attribute filter:

```typescript
const SENSITIVE_KEYS = ['password', 'token', 'apiKey', 'secret', 'authorization'];

init({
  service: 'my-service',
  // A key matching any pattern has its whole value replaced with '[REDACTED]'
  attributeRedactor: { keyPatterns: SENSITIVE_KEYS.map((k) => new RegExp(k, 'i')) },
});
```

```json
// ✅ What actually gets sent to your tracing backend:
{
  "span": "processRequest",
  "attributes": {
    "user.email": "alice@example.com",
    "auth.token": "[REDACTED]"
  }
}
```

SOC2 and GDPR compliance often require filtering at both layers.

### From Logging to Tracing

Structured logging still has limits: logs are isolated events. When a request flows through multiple services, you can't connect the logs. You end up grepping timestamps and hoping.

**Distributed tracing** replaces isolated logs with spans that connect into traces. A single request becomes a tree of operations you can visualize and query.

Setting up OpenTelemetry by hand is painful:

```typescript
// The nightmare: manual OpenTelemetry setup
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { SemanticResourceAttributes } from '@opentelemetry/semantic-conventions';

const sdk = new NodeSDK({
  resource: new Resource({
    [SemanticResourceAttributes.SERVICE_NAME]: 'my-service',
  }),
  traceExporter: new OTLPTraceExporter({ url: process.env.OTEL_ENDPOINT }),
  instrumentations: [getNodeAutoInstrumentations()],
});

sdk.start();
// ... and you still need to manually create spans in your code
```

That is a lot of boilerplate before you've traced a single function, and auto-instrumentation only traces HTTP/database calls, not your business logic.

You want tracing without the setup pain.

---

## The trace() Wrapper

[autotel](https://github.com/jagreehal/autotel) eliminates the OpenTelemetry boilerplate. Instead of configuring SDKs, exporters, and instrumentations, you get a `trace()` function that wraps your functions with automatic spans:

```typescript
import { trace, ctx } from 'autotel';

const getUser = trace(
  'getUser',
  async (
    args: { userId: string },
    deps: GetUserDeps
  ) => {
    ctx.setAttribute('user.id', args.userId);

    const user = await deps.db.findUser(args.userId);
    if (!user) {
      ctx.setStatus({ code: 2, message: 'User not found' });
      return err({ type: 'NOT_FOUND' });
    }

    ctx.setStatus({ code: 1 }); // OK
    return ok(user);
  }
);
```

The function signature is unchanged: `(args, deps) => Promise<Result<User, E>>`. Every call now creates a span in your distributed tracing system.

You set attributes on the span, mark success or failure, and the wrapper handles the rest: timing, error recording, span lifecycle.

```mermaid
graph TD
    subgraph Without["Without trace<br/>Business logic buried under observability boilerplate<br/>manual logging, manual timing, manual error logging"]
    end
    
    subgraph With["With trace<br/>Timing, spans, and lifecycle handled automatically<br/>ctx.setAttribute, ctx.setStatus"]
    end
    
    Without --> With
    
    style Without fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style With fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    
    linkStyle 0 stroke:#0f172a,stroke-width:3px
```

---

## Why This Shape Works

The pattern:

```typescript
const myFunction = trace(
  'myFunction',
  async (args, deps) => {
    // ctx: the ambient TraceContext of the span trace() opened, imported from autotel
    // args: your input
    // deps: your dependencies

    ctx.setAttribute('key', value);
    // ... your logic ...
    ctx.setStatus({ code: 1 });
    return result;
  }
);
```

The `trace()` wrapper gives you a `ctx` for span manipulation, but it doesn't pollute your deps. The span context is separate from your business dependencies.

The wrapper is orthogonal to `fn(args, deps)`. They compose without conflict.

### What trace() Actually Does

If you can't add a new library, you can build a minimal version yourself. `trace()` is a higher-order function:

```typescript
function trace<Args, Deps, R>(
  fn: (ctx: TraceContext) => (args: Args, deps: Deps) => Promise<R>
) {
  return async (args: Args, deps: Deps): Promise<R> => {
    const span = tracer.startSpan(fn.name);
    const ctx = {
      setAttribute: (k: string, v: unknown) => span.setAttribute(k, v),
      setStatus: (s: { code: number; message?: string }) => span.setStatus(s),
    };

    try {
      const result = await fn(ctx)(args, deps);
      span.end();
      return result;
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.end();
      throw error;
    }
  };
}
```

The conceptual model: wrap a function, create a span, provide context, and clean up. The real library adds more (naming, nested spans, batching), but the pattern is the same.

---

## Testing Traced Functions

Tests don't change.

```typescript
describe('getUser', () => {
  it('returns user when found', async () => {
    const mockUser = { id: '123', name: 'Alice' };
    const deps = {
      db: { findUser: vi.fn().mockResolvedValue(mockUser) },
    };

    const result = await getUser({ userId: '123' }, deps);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual(mockUser);
    }
  });
});
```

You don't mock the tracer or the logger, or add special setup. Assert the outcome, never that a log line was written. When tracing is disabled (no OpenTelemetry endpoint), `trace()` is a no-op wrapper. Your tests run against the same function signature as before.

The same holds for `ctx`: with no active span it no-ops rather than throws, so instrumentation cannot be the thing that fails a request. If a test does need to assert on what you recorded (the `gen_ai` attributes in [Point-in-Time Capture](../point-in-time-capture), say), autotel ships `createMemoryExporter()` from `autotel/testing`, which returns spans as plain objects you can `find` on. Use it when the attribute is the behaviour under test. For the few telemetry contracts something reads (span status that sampling keeps, span names, metric names that dashboards query), `createTraceCollector()` from the same module gives you `collector.expectSpan('payment.charge')` to check status and attributes on the paths that matter.

---

## Nested Traces Work Automatically

When traced functions call other traced functions, spans nest automatically:

```typescript
const createOrder = trace(
  'createOrder',
  async (args: CreateOrderArgs, deps: CreateOrderDeps) => {
    ctx.setAttribute('order.userId', args.userId);

    // These create child spans automatically
    const user = await getUser({ userId: args.userId }, deps);
    const inventory = await checkInventory({ productId: args.productId }, deps);
    const payment = await processPayment({ amount: args.total }, deps);

    // ...
    return ok(order);
  }
);
```

The resulting trace looks like:

```text
createOrder (span)
├── getUser (child span)
├── checkInventory (child span)
└── processPayment (child span)
```

The wrapper propagates context, so you don't have to.

---

## Integrating With Results

Your Result types map to span status:

```typescript
const getUser = trace(
  'getUser',
  async (args: { userId: string }, deps: GetUserDeps) => {
    ctx.setAttribute('user.id', args.userId);

    const result = await getUserCore(args, deps);

    // Map Result to span status
    if (!result.ok) {
      ctx.setStatus({ code: 2, message: result.error });
    } else {
      ctx.setStatus({ code: 1 });
    }

    return result;
  }
);
```

### The Observer Pattern for Observability

**Tracing implements the Observer pattern.**

```mermaid
graph TD
    subgraph Core["PURE CORE (Subject)<br/>Business logic: fn args, deps: Result<br/>No knowledge of tracing<br/>Returns Results, doesn't control observability"]
    end
    
    subgraph Observer["OBSERVER LAYER<br/>trace wrapper watches the flow<br/>Result.ok to span.setStatus OK<br/>Result.error to span.setStatus ERROR<br/>Business logic remains blind to telemetry"]
    end
    
    Core --> Observer
    
    style Core fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style Observer fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    
    linkStyle 0 stroke:#0f172a,stroke-width:3px
```

The business function is the **subject**. It produces Results and doesn't know who's watching. The `trace()` wrapper is the **observer**. It watches without interfering.

This preserves the **Pure Core** of your application:

- Business logic knows nothing about OpenTelemetry, Jaeger, or Honeycomb
- You can run the same function with or without tracing
- Tests don't need to mock telemetry
- The function signature remains `(args, deps) => Result<T, E>`

**The right direction of dependency:**

- Tracing should not decide whether the operation succeeded
- The Result decides, tracing records it
- Observability is a side effect, not a control flow mechanism

This separation keeps your core logic pure and testable at scale.

---

## Real Example

```typescript
import { init, trace, track, ctx } from 'autotel';
import { run } from 'awaitly';

// Initialize once at startup
init({
  service: 'order-service',
  endpoint: process.env.OTEL_ENDPOINT,
});

// Types
type CreateOrderDeps = {
  db: Database;
  processPayment: typeof processPayment;
  sendNotification: typeof sendNotification;
};

type CreateOrderArgs = {
  userId: string;
  items: Array<{ productId: string; quantity: number }>;
};

// Traced function
const createOrder = trace(
  'createOrder',
  async (
    args: CreateOrderArgs,
    deps: CreateOrderDeps
  ) => {
    const { userId, items } = args;
    const { db, processPayment, sendNotification } = deps;

    // Set span attributes
    ctx.setAttribute('order.userId', userId);
    ctx.setAttribute('order.itemCount', items.length);

    const result = await run(async ({ step }) => {
      // awaitly emits a child span per step, nested under this one
      const total = await step('calculateTotal', () => calculateTotal({ items }, { db }));
      const payment = await step('processPayment', () =>
        processPayment({ userId, amount: total }, { db })
      );

      const order = await step.try(
        'saveOrder',
        () => db.saveOrder({ userId, items, total, paymentId: payment.id }),
        { error: { type: 'DB_ERROR' } }
      );

      // Track business event
      track('order.completed', {
        orderId: order.id,
        userId,
        total,
        itemCount: items.length,
      });

      return order;
    });

    // Outside run(): inside it the active span, and so ctx, is awaitly's run span
    ctx.setStatus({ code: result.ok ? 1 : 2 });
    return result;
  }
);
```

Every `createOrder` call generates a span with:

- Attributes: userId, itemCount
- Timing: how long it took
- Status: success or failure
- Nested spans: calculateTotal, processPayment, saveOrder. awaitly emits run and step spans through the global OpenTelemetry API, so they nest under the autotel span with no extra wiring (`AWAITLY_TELEMETRY=0` turns them off)
- Business events: order.completed

---

## Factory Stays Clean

Your service factory doesn't change:

```typescript
export function createOrderService({ deps }: { deps: OrderServiceDeps }) {
  return {
    createOrder: (args: CreateOrderArgs) => createOrder(args, deps),
    getOrder: (args: { orderId: string }) => getOrder(args, deps),
  };
}
```

Handlers call the service normally:

```typescript
app.post('/orders', async (req, res) => {
  const result = await orderService.createOrder({
    userId: req.user.id,
    items: req.body.items,
  });

  if (!result.ok) {
    return res.status(500).json({ error: result.error });
  }

  return res.status(201).json(result.value);
});
```

The wrapper traces every call, so handlers need no manual span management.

---

## The Pattern

```typescript
// 1. Define deps type (unchanged; the logger is imported, not a dep)
type MyFunctionDeps = {
  db: Database;
};

// 2. Wrap with trace(), keep deps explicit
const myFunction = trace(
  'myFunction',
  async (
    args: { /* args */ },
    deps: MyFunctionDeps
  ) => {
    // Set attributes
    ctx.setAttribute('key', value);

    // Do work with explicit deps
    const result = await doWork(args, deps);

    // Set status based on result
    ctx.setStatus({ code: result.ok ? 1 : 2 });
    return result;
  }
);

// 3. Test without caring about tracing
const result = await myFunction(args, mockDeps);
```

---

## Semantic Conventions

OpenTelemetry defines [standard attribute names](https://opentelemetry.io/docs/specs/semconv/) that backends understand automatically. Use these instead of inventing your own:

| Standard Key | Instead Of | Why It Matters |
| ------------ | ---------- | -------------- |
| `user.id` | `userId`, `user_id` | Backends can correlate users across services |
| `enduser.id` | `customerId` | Standard for end-user identification |
| `http.method` | `method`, `httpMethod` | Automatic HTTP dashboards |
| `db.system` | `database`, `dbType` | Database performance views |
| `error.type` | `errorCode` | Error aggregation and alerting |
| `gen_ai.request.model` | `llm`, `modelName` | Model cost and latency views; see [Point-in-Time Capture](../point-in-time-capture) |

```typescript
// ❌ Custom keys - backends don't understand these
ctx.setAttribute('userId', args.userId);
ctx.setAttribute('orderTotal', total);

// ✅ Semantic conventions - backends auto-correlate
ctx.setAttribute('user.id', args.userId);
ctx.setAttribute('order.value', total);  // Custom, but follows convention style
```

Standardized keys let Grafana, Honeycomb, and Jaeger build dashboards, correlate data across services, and trigger alerts without custom configuration.

For custom business attributes, follow the naming convention: `{domain}.{attribute}` (e.g., `order.item_count`, `payment.method`).

Two more rules bite in production. Do not guess a name when a convention exists: whoever built the dashboard on the conventions sees your homegrown key as an empty panel and concludes it never happened. And bucket high-cardinality values at instrumentation time (`order.value_band: '100-500'` alongside the raw number), because you cannot group a cohort by a field that is unique per request.

The same goes for span names. Name HTTP server spans by route template (`GET /v1/courses/:id`), never by raw URL (`GET /v1/courses/8f3a...`), or every request gets its own span name and `http.route` is useless for grouping. With Express 5, hand the matched route to autotel from a diagnostics-channel subscriber:

```typescript
import { setHttpServerRoute } from 'autotel';
import { subscribeTracingChannel } from 'autotel/diagnostics';

subscribeTracingChannel<{ req: { baseUrl: string }; route: string }>('express.router.request', {
  start: ({ req, route }) => {
    if (route === '/') return; // app.use() middleware reports '/'
    setHttpServerRoute(req.baseUrl + route);
  },
});
```

The server span records `http.route` and is named after it. Nothing patches Express, so load order does not matter.

---

## Quick Setup

Compare the manual OpenTelemetry setup (15+ lines of imports and configuration) with autotel:

```bash
npm install autotel
```

```typescript
import { init, trace, track, ctx } from 'autotel';

// Initialize once - that's it
init({
  service: 'my-service',
  endpoint: process.env.OTEL_ENDPOINT,
  debug: true, // Console output during development
});

// Wrap functions
const myFunction = trace('myFunction', async (args, deps) => {
  // Your code here; read the span through the imported ctx
});
```

### Sending Traces to Backends

Set the `OTEL_ENDPOINT` environment variable to send traces to your backend:

| Backend | Endpoint |
| ------- | -------- |
| Honeycomb | `https://api.honeycomb.io:443` (set `HONEYCOMB_API_KEY`) |
| Grafana Tempo | `http://tempo:4318/v1/traces` |
| Jaeger | `http://jaeger:4318/v1/traces` |
| Local dev | Use `debug: true` for console output |

For Honeycomb, also set the team header:

```typescript
init({
  service: 'my-service',
  endpoint: 'https://api.honeycomb.io:443',
  headers: { 'x-honeycomb-team': process.env.HONEYCOMB_API_KEY },
});
```

**[Full autotel documentation](https://github.com/jagreehal/autotel)**

---

## Trust Incoming Trace Context Only From Your Edge

OpenTelemetry's HTTP instrumentation honours any `traceparent` a request carries. On a public API that means any caller picks the trace its request lands in. It can choose trace ids, hide a request inside someone else's trace, set the sampled flag to force its requests to be kept, and send `baggage` your code may read.

A trace header is input like any other. Trust it only when something you control wrote it.

```typescript
// ❌ Default: the caller's traceparent becomes your span's parent
init({ service: 'catalogue-api', instrumentations: [new HttpInstrumentation()] });

// ✅ Drop the W3C headers before the server span starts, unless a trusted gateway sets them
function dropIncomingTrace(request: IncomingMessage) {
  delete request.headers.traceparent;
  delete request.headers.tracestate;
  delete request.headers.baggage;
  return {};
}

init({
  service: 'catalogue-api',
  instrumentations: [
    new HttpInstrumentation(
      process.env.TRUST_INCOMING_TRACE === 'true' ? {} : { startIncomingSpanHook: dropIncomingTrace },
    ),
  ],
});
```

`startIncomingSpanHook` runs before the instrumentation reads the trace headers, so every request starts a trace of its own. Set `TRUST_INCOMING_TRACE=true` only behind a gateway that ignores the client's header and starts the trace itself. The worked example's Kong config does that (`propagation.extract: []`, `inject: [w3c]`), so Node's spans join Kong's. The flag is read straight from `process.env`, not through validated config, because instrumentation loads before config resolves.

A `trustIncomingTraceContext` option for autotel's `init()` is in progress upstream. Until it ships, the hook above is the way to do it. See [Traces start in the caller](https://jagreehal.github.io/production-api-design-patterns/operations/traces-start-in-the-caller/) for the full reasoning, including where sampling moves once a gateway starts the trace.

---

## Log-to-Trace Correlation

A common pitfall: you find a slow trace in Jaeger, but you can't find the corresponding detailed logs in your log aggregator. Traces and logs don't "talk" to each other.

**The Correlation Pattern:** Every log line should carry the current `trace_id` and `span_id`. Let autotel's pino instrumentation add them; don't add them by hand:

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
logger.info({ orderId: args.orderId }, 'Processing order');
```

- The logger is imported, never injected through `deps`, and there's no per-request child logger to thread through calls. The active span supplies the context.
- Create the logger after `init()`. pino is patched as it loads, so a logger built earlier writes lines with no trace id; autotel warns at startup.
- Without the instrumentation (an unsupported logger), read the active span with `@opentelemetry/api` and add the ids in a pino `mixin`, once, in the logger module.

Now every log line includes tracing context:

```json
{
  "level": "info",
  "msg": "Processing order",
  "orderId": "order-123",
  "trace_id": "abc123def456...",
  "span_id": "789xyz..."
}
```

You can now "one-click jump" from a trace span to the detailed logs of that operation. In Grafana, you can link Loki logs to Tempo traces. In Honeycomb, you can query logs and traces together.

You debug in one place instead of switching between two separate tools.

---

## Canonical Log Lines (Wide Events)

Traditional logging has a problem structured logging doesn't solve: **logs are optimized for writing, not querying**.

When a user reports "checkout failed," you need to find that specific request across potentially millions of log lines. With traditional logging, you get multiple scattered entries per request:

```text
[INFO] Checkout started userId=user-123
[INFO] Cart loaded cartId=cart-1 itemCount=2
[INFO] Payment processing started
[ERROR] Payment failed: card_declined
```

Each line has partial context. To reconstruct what happened, you need to:

1. Search for the userId
2. Find the cartId from a different log line
3. Correlate by timestamp
4. Hope you don't mix up concurrent requests

**Canonical log lines** (also called "wide events") solve this by emitting **one comprehensive log per request** with all context:

```json
{
  "level": "info",
  "msg": "[processCheckout] Request completed",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "spanId": "00f067aa0ba902b7",
  "duration_ms": 124.7,
  "status_code": 500,
  "user.id": "user-123",
  "user.subscription": "premium",
  "user.lifetime_value_cents": 284700,
  "cart.id": "cart-1",
  "cart.item_count": 2,
  "cart.total_cents": 7998,
  "cart.coupon_applied": "SAVE20",
  "payment.method": "card",
  "payment.provider": "stripe",
  "payment.latency_ms": 150,
  "error.type": "PaymentError",
  "error.code": "card_declined"
}
```

You can now run queries that scattered log lines can't answer:

```sql
-- Find all checkout failures for premium users
SELECT * FROM logs
WHERE user.subscription = 'premium'
  AND error.code IS NOT NULL;

-- Group errors by code
SELECT error.code, COUNT(*)
FROM logs
WHERE error.code IS NOT NULL
GROUP BY error.code;

-- Find slow checkouts with coupons
SELECT * FROM logs
WHERE duration_ms > 200
  AND cart.coupon_applied IS NOT NULL;
```

### Enabling Canonical Log Lines in autotel

autotel supports canonical log lines with a single configuration option:

```typescript
import { init, trace, ctx, setUser, httpServer } from 'autotel';
import pino from 'pino';

const logger = pino({ level: 'info' });

init({
  service: 'checkout-api',
  canonicalLogLines: {
    enabled: true,
    rootSpansOnly: true, // One log per request, not per span
    logger, // Emit via Pino
  },
});
```

`canonicalLogLines.logger` is where the app logger goes. Don't also pass it as `init({ logger })`: that option only receives autotel's own diagnostics.

Then accumulate context throughout your request:

```typescript
const processCheckout = trace('processCheckout', async (req: CheckoutRequest) => {
  // User context (setUser adds standard user.id attribute)
  setUser(ctx, { id: req.userId, email: user.email });

  // Custom user attributes
  ctx.setAttributes({
    'user.subscription': user.subscription,
    'user.lifetime_value_cents': user.lifetimeValueCents,
  });

  // HTTP context
  httpServer(ctx, {
    method: 'POST',
    route: '/api/checkout',
    statusCode: 200,
  });

  // Business context accumulates as you process
  ctx.setAttributes({
    'cart.id': req.cartId,
    'cart.item_count': items.length,
    'cart.total_cents': total,
    'payment.method': req.paymentMethod,
    'payment.provider': 'stripe',
  });

  // If error occurs, add error context
  if (paymentFailed) {
    ctx.setAttributes({
      'error.type': 'PaymentError',
      'error.code': 'card_declined',
      'error.retriable': true,
    });
  }

  // When span ends, autotel emits ONE canonical log with ALL attributes
  return result;
});
```

### Why This Works

The pattern follows **tail sampling**: you decide what to log after the span completes, when you know the full picture (duration, status, all accumulated context). This is more useful than head sampling (logging at the start when you don't know what will happen).

Key characteristics of canonical log lines:

- **High cardinality**: Include user IDs, order IDs, trace IDs (fields with many unique values that enable precise queries)
- **Flat structure**: Use dot-notation (`user.id`, `cart.total_cents`) instead of nested objects for easier querying
- **Emitted at span end**: All context is available, including duration and final status
- **One per request**: Set `rootSpansOnly: true` to emit only for root spans

For a complete working example, see the [autotel canonical logs example](https://github.com/jagreehal/autotel/tree/main/apps/example-canonical-logs).

**Further reading:** The "logs are optimized for writing, not querying" insight comes from Boris Tane's article [Logging Sucks](https://arrangeactassert.com/posts/logging-sucks/), which introduces the wide events pattern and the "Wide Event Builder Simulator" concept.

---

## The Rules

1. **Use structured logging.** JSON fields, not string interpolation. Use Pino with redaction for both logs and span attributes.
2. **Wrap with trace().** Observability is orthogonal to business logic (Observer pattern).
3. **Use semantic conventions.** Standard attribute names (`user.id`, `http.method`) enable automatic backend correlation.
4. **Correlate logs and traces.** Let the pino instrumentation add `trace_id` and `span_id` to every line, with the logger as a module singleton created after `init()`. Never pass a logger or trace id through deps.
5. **Emit canonical log lines.** One wide event per request with all context. Optimize for querying, not writing.
6. **Map Result to span status.** ok = success, err = failure.
7. **Nested traces work automatically.** No manual context passing.
8. **Tests don't change.** trace() is transparent when tracing is disabled. Don't assert on log calls; check span status, names and metric names with the trace collector only where something reads them.
9. **Trust incoming trace context only from your edge.** Drop `traceparent`, `tracestate` and `baggage` unless a gateway you control set them.
10. **Name server spans by route template.** `GET /v1/courses/:id`, not the raw URL.

---

## What's Next

Your functions are now observable: when something fails, you can trace what happened.

But traces expire. Retention keeps them for days or weeks, not years. Some questions arrive long after the trace is gone: "What rate did we convert at? Which card did we charge?"

You answer those from a record you wrote at the moment of the decision.

---

*Next: [Point-in-Time Capture](..//point-in-time-capture). Recording every decision's inputs when you act on them, so you can answer for them forever.*
