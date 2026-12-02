---
title: API Design Patterns
description: Build production-ready HTTP APIs with clean handlers, consistent error mapping, health checks, and graceful shutdown.
---

*Previously: [Configuration at the Boundary](..//configuration). We learned to validate config at startup. Next, you build APIs that use all these patterns together.*

---

You've built functions with explicit deps, validated at the boundary, and returned Results instead of throwing. Your code is observable and resilient.

Now you need to expose it over HTTP.

Many teams stumble here. They have clean internal code, but their API layer is a mess of inconsistent error formats, missing health checks, and ad-hoc security.

> **Worked example**: [production-api-design-patterns](https://github.com/jagreehal/production-api-design-patterns) is a course catalogue API that implements every pattern in this chapter end to end, from Problem Details errors and If-Match saves to a CI gate on breaking contract changes. Its [book](https://jagreehal.github.io/production-api-design-patterns/) explains each decision.

---

## The Handler Layer: Where HTTP Meets Your Domain

Your HTTP handlers have exactly one job: **translate between HTTP and your domain**.

```mermaid
graph TD
    A[HTTP Request] --> B{Handler}
    B --> C[Validate Input<br/>Zod via framework]
    C --> D[Call Business Logic<br/>fn args, deps → Result]
    D --> E[Map Result to HTTP Response]
    E --> F[HTTP Response]

    style A fill:#f8fafc,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style B fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style C fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style D fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style E fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style F fill:#f8fafc,stroke:#0f172a,stroke-width:2px,color:#0f172a

    linkStyle 0 stroke:#0f172a,stroke-width:3px
    linkStyle 1 stroke:#0f172a,stroke-width:3px
    linkStyle 2 stroke:#0f172a,stroke-width:3px
    linkStyle 3 stroke:#0f172a,stroke-width:3px
    linkStyle 4 stroke:#0f172a,stroke-width:3px
```

Handlers should be thin. They don't contain business logic. They:

1. Receive HTTP input (already validated by the framework)
2. Call business functions with validated args and injected deps
3. Map the Result to an HTTP response

---

## Input Validation: The Framework's Job

Modern API frameworks (orpc, tRPC, Hono with Zod) handle validation at the boundary:

```typescript
import { os, ORPCError } from "@orpc/server";
import { z } from "zod";

const UserCreate = z.object({
  name: z.string()
    .min(1, "Name cannot be empty")
    .max(100, "Name must be less than 100 characters"),
  email: z.string()
    .email("Invalid email format"),
  age: z.number()
    .int("Age must be an integer")
    .min(0, "Age cannot be negative")
    .max(150, "Age must be realistic")
    .optional(),
});

export const createUser = os
  .input(UserCreate)  // Validated BEFORE handler runs
  .output(UserResponse)
  .handler(async ({ input }) => {
    // input is already validated and typed
    // If validation failed, handler never runs
    return createUserLogic(input, deps);
  });
```

This is [Validation at the Boundary](..//validation) in action. The handler never sees invalid data.

### Sanitize After Validation

Validation ensures data is shaped correctly. Sanitization normalizes it:

```typescript
.handler(async ({ input }) => {
  const user = {
    id: crypto.randomUUID(),
    name: input.name.trim(),              // Remove whitespace
    email: input.email.toLowerCase(),      // Normalize to lowercase
    age: input.age,
  };
  return deps.db.saveUser(user);
});
```

---

## Response Schemas: Control Your Output

Define what goes out, the same way you define what comes in:

```typescript
const UserResponse = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string(),
  // Note: password_hash is NOT included
});

export const getUser = os
  .input(z.object({ userId: z.string().uuid() }))
  .output(UserResponse)  // Filters and validates output
  .handler(async ({ input }) => {
    const user = await deps.db.findUser(input.userId);
    // Even if db returns password_hash, it's stripped
    return user;
  });
```

Output schemas:
- Prevent accidental exposure of sensitive fields
- Document what clients can expect
- Enable OpenAPI generation
- Catch bugs where you return the wrong shape

---

## Error Handling: Two Approaches

### Approach 1: Framework Errors (Simple APIs)

For straightforward CRUD APIs, use your framework's error type directly:

```typescript
import { ORPCError } from "@orpc/server";

export const getUser = os
  .input(z.object({ userId: z.string().uuid() }))
  .output(UserResponse)
  .handler(async ({ input }) => {
    const user = await deps.db.findUser(input.userId);

    if (!user) {
      throw new ORPCError("NOT_FOUND", {
        status: 404,
        message: `User with id ${input.userId} not found`,
      });
    }

    return user;
  });
```

This works well when:
- Your business logic is simple
- Handlers call database directly
- You don't need to compose multiple operations

### Approach 2: Result Types (Complex APIs)

For complex business logic, use [Result types](..//errors) internally and map at the boundary:

```typescript
import { trace } from "./observability";
import { logger } from "./logger"; // module singleton, not a dep

// Business function returns Result - wrapped with trace() for observability
const getUser = trace(
  { name: "getUser" },
  async (
    args: { userId: string },
    deps: GetUserDeps
  ): AsyncResult<User, { type: 'NOT_FOUND' } | { type: 'DB_ERROR' }> => {
    try {
      const user = await deps.db.findUser(args.userId);
      return user ? ok(user) : err({ type: 'NOT_FOUND' });
    } catch {
      return err({ type: 'DB_ERROR' });
    }
  }
);

// Handler maps Result to HTTP
const errorToStatus: Record<string, number> = {
  NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  VALIDATION_FAILED: 400,
  CONFLICT: 409,
  DB_ERROR: 500,
};

export const getUserEndpoint = os
  .input(z.object({ userId: z.string().uuid() }))
  .output(UserResponse)
  .handler(async ({ input, context }) => {
    const { requestId } = context as AppContext;

    logger.info({ userId: input.userId }, "Fetching user");
    const result = await getUser({ userId: input.userId }, deps);

    if (!result.ok) {
      logger.warn({ userId: input.userId, error: result.error }, "User fetch failed");
      throw new ORPCError(result.error, {
        status: errorToStatus[result.error] ?? 500,
        data: createErrorResponse(result.error, `Error: ${result.error}`, requestId),
      });
    }

    return result.value;
  });
```

This works well when:
- Business logic is complex
- You're composing multiple operations
- You want exhaustive error handling

### Consistent Error Envelope

Regardless of which approach you use, clients benefit from a **stable JSON error shape**:

```typescript
// Define a canonical error response
const ErrorResponse = z.object({
  code: z.string(),           // Machine-readable: "NOT_FOUND", "VALIDATION_FAILED"
  message: z.string(),        // Human-readable explanation
  requestId: z.string(),      // The trace id: support can look up the trace and its logs
  details: z.unknown().optional(),  // Field errors, retry info, etc.
});

// Create errors consistently
function createErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: unknown
): z.infer<typeof ErrorResponse> {
  return { code, message, requestId, details };
}

// Usage in handler
throw new ORPCError(result.error, {
  status: errorToStatus[result.error] ?? 500,
  data: createErrorResponse(
    result.error,
    errorMessages[result.error],
    context.requestId,
    result.details
  ),
});
```

> **Rule: `ORPCError(code)` must match `ErrorResponse.code`**. Using the same string for both simplifies logs, metrics, and client error handling. For example, `throw new ORPCError("NOT_FOUND", { data: createErrorResponse("NOT_FOUND", ...) })`. Never mix codes like `ORPCError("BAD_REQUEST")` with `createErrorResponse("MISSING_FIELD")`.

**What a consistent envelope gives you:**
- Clients write one error handler that works everywhere
- Observability tools can parse and aggregate errors consistently
- `requestId` enables support to correlate user reports with logs

> **Tip**: Also return `requestId` in the `X-Request-ID` response header. Clients can surface it even without parsing JSON, and it's visible in browser dev tools. Set this header centrally in middleware (not in each handler):
>
> ```typescript
> // In your top-level request middleware or response hook
> response.headers.set("X-Request-ID", context.requestId);
> ```

### Prefer Problem Details (RFC 9457)

The envelope above is home-made. There is a standard for the same job: [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details (it replaced RFC 7807). Use it, and keep your fields as extension members:

```typescript
const ErrorBody = z.object({
  type: z.url(),           // The code as a URI: .../problems/course-changed
  title: z.string(),       // The status's reason phrase: "Precondition Failed"
  status: z.number().int(),
  detail: z.string(),      // For people. It may change; never parse it
  code: z.string(),        // Stable and machine-readable: branch on this
  requestId: z.string(),
  details: z.unknown().optional(),
});

const PROBLEM_TYPES = "https://api.example.com/problems/";

function sendProblem(problem: ApiProblem, requestId: string, res: Response) {
  res.status(problem.status).type("application/problem+json").send(JSON.stringify({
    type: `${PROBLEM_TYPES}${problem.code.toLowerCase().replaceAll("_", "-")}`,
    title: STATUS_CODES[problem.status] ?? "Error",
    status: problem.status,
    detail: problem.message,
    code: problem.code,
    requestId,
    ...(problem.details !== undefined && { details: problem.details }),
  }));
}
```

**Why Problem Details over a custom envelope?**
- Generic clients, gateways, and tools read `type`, `title`, `status`, `detail` without knowing your API
- You lose nothing: `code`, `requestId`, and `details` ride along as extension members
- Make `type` resolve to a docs page per code, so a developer can paste it into a browser and read what went wrong and what to do

Everything said about the envelope still holds: one shape for every error, from every layer. Document `code` as an open set, not an enum, so adding a code is not a breaking change for generated clients; clients handle an unknown code by its status.

The worked example's [One error body](https://jagreehal.github.io/production-api-design-patterns/http/one-error-body/) shows the full shape, and each `type` URL lands on a page in its problem types list.

### Standard Error Mapping

Map all error types consistently:

```typescript
// Error codes and their HTTP status
const errorToStatus: Record<string, number> = {
  // Domain errors
  NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  CONFLICT: 409,
  OUT_OF_STOCK: 422,
  INVALID_PRODUCT: 422,
  // Infrastructure errors
  DB_ERROR: 500,
  EXTERNAL_SERVICE_ERROR: 503,
  // Validation
  VALIDATION_FAILED: 400,
  MISSING_IDEMPOTENCY_KEY: 400,
};

// Human-readable messages (don't expose internal details!)
const errorMessages: Record<string, string> = {
  NOT_FOUND: "The requested resource was not found",
  UNAUTHORIZED: "Authentication required",
  FORBIDDEN: "You don't have permission to perform this action",
  CONFLICT: "This action conflicts with existing data",
  OUT_OF_STOCK: "Product is out of stock",
  INVALID_PRODUCT: "Product does not exist",
  DB_ERROR: "An unexpected error occurred",
  EXTERNAL_SERVICE_ERROR: "A downstream service is unavailable",
  VALIDATION_FAILED: "Request validation failed",
  MISSING_IDEMPOTENCY_KEY: "Idempotency-Key header is required",
};

// Framework validation errors → consistent envelope
function handleZodError(error: z.ZodError, requestId: string) {
  return createErrorResponse(
    "VALIDATION_FAILED",
    "Request validation failed",
    requestId,
    error.issues.map(e => ({ path: e.path.join('.'), message: e.message }))
  );
}

// Unknown errors → safe fallback (never leak stack traces!)
// logger is the imported module singleton; trace_id is on the line already
function handleUnknownError(error: unknown, requestId: string) {
  logger.error({ err: error }, "Unhandled error");
  return createErrorResponse(
    "INTERNAL_ERROR",
    "An unexpected error occurred",
    requestId
    // Never include error.message or stack in production responses
  );
}
```

> Install a global error handler (middleware) that converts framework validation errors (Zod) and unknown exceptions into your `ErrorResponse` envelope. Otherwise, validation failures will return the framework's default format.

**Malformed JSON is a 400, not a 500.** Express's body-parser passes the `JSON.parse` failure through `createError(400, err, { type: 'entity.parse.failed' })`. Given an existing error, http-errors adds `status`, `statusCode` and `expose` to it but keeps its class, so the result is still a `SyntaxError`: `isHttpError(error)` is true, `error instanceof HttpError` is false. A handler that trusts a status only from the `HttpError` class (stricter than the shape check, since any library can put `status` and `expose` on an error) treats it as unknown and answers 500, so a client's typo shows up as your outage. Match it explicitly. And send a fixed message rather than the error's own: `expose` is true, and the parser's message can quote the body:

```typescript
// ❌ Only the HttpError class keeps its status: a bad JSON body becomes a 500
const status = error instanceof createHttpError.HttpError ? error.statusCode : 500;

// ✅ Recognise body-parser's tagged SyntaxError first
const MalformedJson = z.object({ type: z.literal("entity.parse.failed"), status: z.literal(400) });

if (MalformedJson.safeParse(error).success) {
  return new ApiProblem({ status: 400, code: "BAD_REQUEST", message: "The body is not valid JSON" });
}
```

Add a test that posts `{not json` and expects 400 with your error body.

### HTTP Status Code Guidelines

| Status | When to Use | Example |
|--------|-------------|---------|
| 200 | Success | User retrieved |
| 201 | Created | User created |
| 204 | Success, no content | User deleted |
| 400 | Bad request (schema/syntax invalid) | Missing required field, wrong type |
| 401 | Unauthorized | No/invalid token |
| 403 | Forbidden | Token valid, but no permission |
| 404 | Not found | User doesn't exist |
| 409 | Conflict | Email already registered |
| 412 | Precondition failed (`If-Match` is stale) | Someone saved the record since you read it |
| 422 | Unprocessable (valid syntax, business rule fails) | Age must be ≥18 for this action |
| 428 | Precondition required | A save sent without `If-Match` |
| 429 | Too many requests (include `Retry-After` header) | Rate limited |
| 500 | Internal error | Unexpected failure |
| 503 | Service unavailable | Downstream service down, shutting down |

**400 vs 422 Rule of Thumb:**
- **400**: The request is syntactically malformed or fails schema validation (Zod catches these)
- **422**: The request is valid JSON/syntax, but violates a business rule that can't be expressed in the schema

```typescript
// 429 with Retry-After header. ORPCError has no headers option:
// set it on context.resHeaders (from ResponseHeadersPlugin)
context.resHeaders?.set("Retry-After", "60");  // Seconds until retry is allowed
throw new ORPCError("TOO_MANY_REQUESTS", {
  status: 429,
  message: "Rate limit exceeded",
});
```

---

## Health Checks: Liveness vs Readiness

Production systems need two types of health checks:

### Liveness: "Is the process alive?"

```typescript
export const health = os
  .input(z.void())
  .output(z.object({
    status: z.literal("healthy"),
    timestamp: z.string(),
  }))
  .handler(async () => {
    return {
      status: "healthy" as const,
      timestamp: new Date().toISOString(),
    };
  });
```

**Liveness probes:**
- Should always succeed if the process is running
- Don't check external dependencies here
- If this fails, orchestrator restarts the container

### Readiness: "Can the process handle traffic?"

```typescript
import { trace } from "./observability";

// Shared checks schema for both success and error responses
const HealthChecks = z.object({
  database: z.boolean(),
  cache: z.boolean(),
  acceptingRequests: z.boolean(),
});

// Success response (HTTP 200)
const ReadyResponse = z.object({
  status: z.literal("ready"),
  checks: HealthChecks,
});

// Error response schema (HTTP 503) - for documentation/client generation
const NotReadyResponse = z.object({
  status: z.literal("not_ready"),
  checks: HealthChecks,
});

export const ready = os
  .input(z.void())
  .output(ReadyResponse)  // Only success case in output schema
  .handler(async () => {
    // Check all critical dependencies
    const dbReady = await checkDatabase();
    const cacheReady = await checkCache();
    const acceptingRequests = !isShuttingDown;

    const checks = { database: dbReady, cache: cacheReady, acceptingRequests };
    const allReady = Object.values(checks).every(Boolean);

    // IMPORTANT: Return 503 when not ready so load balancers route correctly
    if (!allReady) {
      const notReadyResponse: z.infer<typeof NotReadyResponse> = {
        status: "not_ready",
        checks,
      };
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        status: 503,
        data: notReadyResponse,
      });
    }

    return { status: "ready" as const, checks };
  });

// Health check functions should also be traced for visibility
const checkDatabase = trace(
  { name: "checkDatabase" },
  async (): Promise<boolean> => {
    try {
      await db.execute("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }
);

const checkCache = trace(
  { name: "checkCache" },
  async (): Promise<boolean> => {
    try {
      await cache.ping();  // or cache.get("__healthcheck__")
      return true;
    } catch {
      return false;
    }
  }
);
```

> **Why 503?** Load balancers and orchestrators check HTTP status codes, not response bodies. Returning `200` with `status: "not_ready"` will keep routing traffic to unhealthy instances.

**Response contract** (for OpenAPI/client generation):
- **200**: `ReadyResponse` -`{ status: "ready", checks }`
- **503**: `NotReadyResponse` -`{ status: "not_ready", checks }`

Both responses include the same `checks` object so clients can see which dependencies failed. If your framework can't express multiple response schemas (e.g., union types in OpenAPI), document the 503 body in prose and keep the shape stable.

**Readiness probes:**
- Check all dependencies the service needs
- Return `not_ready` during shutdown
- If this fails, orchestrator stops routing traffic

```mermaid
graph TD
    A[Kubernetes/Load Balancer] -->|liveness probe| B{/health}
    A -->|readiness probe| C{/ready}
    B -->|healthy| D[Keep running]
    B -->|unhealthy| E[Restart container]
    C -->|ready| F[Route traffic]
    C -->|not_ready| G[Remove from rotation]

    style A fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style B fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style C fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style D fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style E fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style G fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a

    linkStyle 0 stroke:#0f172a,stroke-width:3px
    linkStyle 1 stroke:#0f172a,stroke-width:3px
    linkStyle 2 stroke:#0f172a,stroke-width:3px
    linkStyle 3 stroke:#0f172a,stroke-width:3px
    linkStyle 4 stroke:#0f172a,stroke-width:3px
    linkStyle 5 stroke:#0f172a,stroke-width:3px
```

---

## Graceful Shutdown

Don't `process.exit()` immediately. Finish in-flight requests first:

```typescript
let isShuttingDown = false;
const activeRequests = new Set<Promise<unknown>>();

function trackRequest<T>(promise: Promise<T>): Promise<T> {
  activeRequests.add(promise);
  void promise.finally(() => activeRequests.delete(promise));  // void silences floating-promise lint
  return promise;
}

async function gracefulShutdown(signal: string) {
  console.log(`Received ${signal}, starting graceful shutdown...`);

  // 1. Stop accepting new requests
  isShuttingDown = true;

  // 2. Wait for in-flight requests OR timeout (whichever comes first)
  const SHUTDOWN_TIMEOUT_MS = 10_000;

  const allRequestsComplete = Promise.allSettled(activeRequests);
  const timeout = new Promise<void>(resolve =>
    setTimeout(() => {
      if (activeRequests.size > 0) {
        console.warn(`Forced shutdown: ${activeRequests.size} requests still active`);
      }
      resolve();
    }, SHUTDOWN_TIMEOUT_MS)
  );

  await Promise.race([allRequestsComplete, timeout]);

  // 3. Close resources
  await db.close();
  console.log("Graceful shutdown complete");
  process.exit(0);
}

// Register handlers
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Handle unexpected errors too
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
  gracefulShutdown("uncaughtException");
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
  gracefulShutdown("unhandledRejection");
});
```

> **Bounded tracking**: The `activeRequests` Set only holds references to pending promises. Once they settle, `finally()` removes them. For high-throughput services, consider capping tracked requests or using a counter instead of storing promise references.

### In Handlers: Reject During Shutdown

```typescript
.handler(async ({ input }) => {
  if (isShuttingDown) {
    throw new ORPCError("SERVICE_UNAVAILABLE", {
      status: 503,
      message: "Server is shutting down",
    });
  }

  return trackRequest(doWork(input));
});
```

---

## Request Context: Logging and Tracing

Context carries what handlers need as data: the request, the user, and the request ID the error envelope returns. It doesn't carry a logger or trace ids. The logger is a module singleton you import, and autotel's pino instrumentation adds `trace_id`/`span_id` from the active span to every line (see [OpenTelemetry](..//opentelemetry)).

```typescript
import { trace } from '@opentelemetry/api';

type AppContext = {
  requestId: string;         // Part of the response contract (error body, X-Request-ID)
  req: Request;              // Original request (for headers, etc.)
  user?: {                   // Set by authMiddleware
    id: string;
    email: string;
    role: string;
  };
};

// Middleware: Create context for each request
async function handleRequest(req: Request): Promise<Response> {
  // The request ID is the trace id. The HTTP instrumentation has already started
  // the span (continuing the caller's traceparent), so don't generate a second ID.
  const requestId = trace.getActiveSpan()?.spanContext().traceId ?? 'untraced';

  const context: AppContext = {
    req,  // Original request for headers access
    requestId,
  };

  // Pass context to handlers
  const result = await handler.handle(req, { context });

  // response is undefined when no procedure matched the path
  return result.response ?? new Response("Not Found", { status: 404 });
}
```

### Logger Configuration: Redaction and Structure

Configure your logger once, in its own module, to automatically redact sensitive data. Import it where you log; create it after autotel's `init()` so pino is already instrumented:

```typescript
// logger.ts
import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',

  // Automatically redact sensitive fields (they become "[Redacted]")
  redact: {
    paths: [
      'password',
      'password_hash',
      'token',
      'api_key',
      'secret',
      'authorization',
      '*.password',      // Nested in any object
      '*.token',
      'req.headers.authorization',
    ],
    remove: true,  // Remove entirely instead of showing "[Redacted]"
  },

  // Development: pretty print; Production: JSON
  transport: process.env.NODE_ENV !== 'production'
    ? { target: 'pino-pretty', options: { colorize: true } }
    : undefined,
});
```

### Structured Logging in Handlers

Use JSON fields, not string interpolation:

```typescript
.handler(async ({ input, context }) => {
  // logger is imported from ./logger, not taken from context

  // ✅ Structured - object first, constant message
  logger.info({ userId: input.userId, action: 'getUser' }, "Fetching user");

  // ❌ Avoid: logger.info(`Fetching user ${input.userId}`)
  // ❌ Avoid: logger.info("Fetching user", { userId }) - pino drops the object

  const result = await getUser({ userId: input.userId }, deps);

  if (!result.ok) {
    logger.warn({
      userId: input.userId,
      error: result.error,
    }, "User not found");
    throw new ORPCError(result.error, { status: errorToStatus[result.error] ?? 500 });
  }

  return result.value;
});
```

### Canonical Log Lines (Wide Events)

Instead of scattered log entries, emit **one comprehensive log per request** with all context:

```typescript
// Pseudocode: Emitted in top-level middleware after handler completes
// Variables: context, req, response, startTime, input, error come from middleware scope
logger.info({
  // Request context (trace_id/span_id are added by the pino instrumentation)
  method: req.method,
  path: new URL(req.url).pathname,

  // Timing
  duration_ms: Date.now() - startTime,
  status_code: response.status,

  // Business context
  'user.id': context.user?.id,
  'order.item_count': input.items?.length,

  // Error info (if any)
  'error.code': error?.code,
}, 'Request completed');
```

**Why canonical log lines?**
- Single log entry contains everything for analysis
- Enables powerful queries: `SELECT * FROM logs WHERE user.id = 'x' AND error.code IS NOT NULL`
- Reduces log volume while increasing information density

### Semantic Conventions

Use [OpenTelemetry semantic conventions](https://opentelemetry.io/docs/specs/semconv/) for consistent attribute names:

| Standard Key | Instead Of | Why It Matters |
|-------------|-----------|----------------|
| `user.id` | `userId`, `user_id` | Backends correlate users across services |
| `http.method` | `method` | Automatic HTTP dashboards |
| `http.status_code` | `status`, `statusCode` | Standardized metrics |
| `db.system` | `database` | Database performance views |
| `error.type` | `errorCode` | Error aggregation and alerting |
| `service.name` | `serviceName` | Service topology maps |

### Log-to-Trace Correlation

Every log line should carry `trace_id` and `span_id` to enable "one-click jump" from traces to logs. Don't add them by hand: enable autotel's pino instrumentation and the active span supplies them:

```typescript
// instrumentation.ts, loaded before the app
init({
  service: 'orders-api',
  autoInstrumentations: ['http', 'pino'],
  logs: true, // export pino records as OTLP logs
});

// anywhere: no logger in context, no trace id passed around
logger.info({ userId: args.userId }, 'Processing user request');
```

See [OpenTelemetry](..//opentelemetry) for the setup and the fallback when the instrumentation isn't available.

---

## CORS Configuration

Cross-Origin Resource Sharing requires explicit configuration:

```typescript
const ALLOWED_ORIGINS = new Set([
  'https://app.example.com',
  'https://admin.example.com',
]);

const corsConfig = {
  // IMPORTANT: With credentials: true, you CANNOT use origin: '*'
  // You must echo the specific origin from an allowlist
  origin: (requestOrigin: string | undefined) => {
    // No Origin header = not a browser CORS request (curl, server-to-server)
    if (!requestOrigin) return true;  // Allow non-browser requests
    if (process.env.NODE_ENV !== 'production') return requestOrigin;  // Dev: echo any
    return ALLOWED_ORIGINS.has(requestOrigin) ? requestOrigin : false;
  },

  // Allowed methods
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],

  // Allowed headers (include Idempotency-Key for mutations)
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'Idempotency-Key'],

  // Exposed headers (clients can read these)
  exposedHeaders: ['X-Request-ID', 'X-Rate-Limit-Remaining', 'Retry-After'],

  // Allow credentials (cookies, auth headers)
  credentials: true,

  // Required when origin varies per-request
  vary: ['Origin'],

  // Preflight cache duration
  maxAge: 86400,  // 24 hours
};
```

> Browsers reject `credentials: true` with `Access-Control-Allow-Origin: *`. Always echo the specific allowed origin and include `Vary: Origin` so caches don't mix up responses.

> **Non-browser requests**: When `Origin` is absent (curl, server-to-server), CORS doesn't apply, because CORS is a browser-only policy. You don't need to set any CORS headers for these requests; process them normally.

### Common CORS Mistakes

| Mistake | Problem | Fix |
|---------|---------|-----|
| `origin: '*'` with `credentials: true` | Browsers reject this combination | Echo specific origin from allowlist |
| Missing `Vary: Origin` | Cached responses leak across origins | Add `Vary: Origin` header |
| `origin: '*'` in production | Any site can make requests | Whitelist specific origins |
| Missing `credentials: true` | Cookies not sent | Enable if using auth cookies |
| Forgetting OPTIONS handler | Preflight fails | Framework usually handles this |
| Not exposing custom headers | Clients can't read them | Add to `exposedHeaders` |

### Framework CORS Plugins

Many frameworks provide CORS plugins that handle the boilerplate:

```typescript
import { CORSPlugin } from "@orpc/server/plugins";
import { RPCHandler } from "@orpc/server/fetch";

const handler = new RPCHandler(router, {
  plugins: [
    new CORSPlugin({
      origin: (origin) => {
        // No Origin = not a browser CORS request (curl, server-to-server)
        // Return null = "don't emit any CORS headers" (request proceeds normally)
        // This is NOT a rejection - CORS is browser-only enforcement
        if (!origin) return null;
        // Return origin string to allow, null to deny (browser blocks the request)
        return ALLOWED_ORIGINS.has(origin) ? origin : null;
      },
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
      maxAge: 86400,
      credentials: true,
    }),
  ],
});
```

> **Tip**: Using a plugin ensures consistent CORS handling and proper preflight (OPTIONS) responses. Manual CORS headers are error-prone.

---

## Idempotency: Safe Retries for Mutations

For `POST`/`PUT` endpoints that create or mutate data, implement **idempotency keys** via the `Idempotency-Key` header to prevent duplicate operations when clients retry:

```typescript
import { trace } from "./observability";

// Domain input only - idempotency key comes from header, not body
const CreateOrderInput = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive(),
});

// Business logic wrapped with trace() for observability
const createOrderWorkflow = trace(
  { name: "createOrderWorkflow" },
  async (
    args: { productId: string; quantity: number; userId: string },
    deps: OrderDeps
  ): AsyncResult<Order, { type: 'OUT_OF_STOCK' } | { type: 'INVALID_PRODUCT' }> => {
    // ... business logic here
  }
);

export const createOrder = os
  .input(CreateOrderInput)
  .output(OrderResponse)
  .handler(async ({ input, context }) => {
    const { requestId, user, req } = context as AppContext;

    // Read idempotency key from header (standard approach)
    const idempotencyKey = req.headers.get('idempotency-key');
    if (!idempotencyKey) {
      throw new ORPCError("MISSING_IDEMPOTENCY_KEY", {
        status: 400,
        data: createErrorResponse("MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header required", requestId),
      });
    }

    // Claim the key atomically (SET NX, a unique insert): a get-then-set lets two concurrent retries both run
    const claimed = await deps.idempotencyStore.claim(idempotencyKey, { ttl: 86400 });
    if (!claimed) {
      const existing = await deps.idempotencyStore.get(idempotencyKey);
      if (existing?.response) {
        logger.info({ idempotencyKey }, "Returning cached response (idempotent retry)");
        return existing.response;
      }
      throw new ORPCError("CONFLICT", { status: 409, message: "A request with this Idempotency-Key is still in progress" });
    }

    // Process the request
    logger.info({ idempotencyKey, productId: input.productId }, "Creating order");
    const result = await createOrderWorkflow({ ...input, userId: user.id }, deps);

    if (!result.ok) {
      logger.warn({ idempotencyKey, error: result.error }, "Order creation failed");
      await deps.idempotencyStore.release(idempotencyKey);  // Let the client retry
      throw new ORPCError(result.error, {
        status: errorToStatus[result.error] ?? 500,
        data: createErrorResponse(result.error, errorMessages[result.error], requestId),
      });
    }

    // Cache the response (with TTL, e.g., 24 hours)
    await deps.idempotencyStore.set(idempotencyKey, {
      response: result.value,
      createdAt: new Date(),
    }, { ttl: 86400 });

    logger.info({ idempotencyKey, orderId: result.value.id }, "Order created");
    return result.value;
  });
```

**Client usage:**
```bash
curl -X POST https://api.example.com/orders \
  -H "Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000" \
  -H "Content-Type: application/json" \
  -d '{"productId": "...", "quantity": 1}'
```

**Without idempotency keys:**
- Client times out → retries → you get duplicate orders
- Load balancer retries during deploy → duplicate database records
- User double-clicks submit button → double charges

**Implementation strategies:**
- **Database unique constraint**: Use idempotency key as part of unique index
- **Distributed cache**: Redis with TTL for stateless services
- **Client-side**: Generate UUID before first request attempt

**Pick a key that survives retries.** The key must be the same on every attempt at the *same* operation. A fresh UUID per attempt defeats the point. So does a commit SHA for a CI bot that posts once per PR, because the SHA changes on every push. Key on whatever is stable across attempts: the client's operation id, or the transfer id from [Point-in-Time Capture](../point-in-time-capture).

> **Don't retry non-idempotent writes without idempotency keys.** This is a common cause of production incidents.

---

## OpenAPI Generation

Your API should document itself:

```typescript
import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";

const generator = new OpenAPIGenerator({
  schemaConverters: [new ZodToJsonSchemaConverter()],
});

// Generate OpenAPI spec from router (generate() is async)
const spec = await generator.generate(router, {
  info: {
    title: "My API",
    version: "1.0.0",
    description: "API documentation generated from code",
  },
});

// Serve spec at /openapi.json
app.get("/openapi.json", () => Response.json(spec));

// Optionally serve Swagger UI
app.get("/docs", () => serveSwaggerUI("/openapi.json"));
```

Benefits:
- Documentation always matches implementation
- Generate client SDKs automatically
- Validate against spec in CI
- Third-party integrations get accurate docs

### Commit the Contract and Gate It in CI

Generating the document is half the job. Commit it (`contracts/openapi.json`), so a reviewer sees every contract change in the diff. Then make two checks fail:

```typescript
// contract.test.ts: the committed file must match what the routes generate
it("matches the routing (run pnpm contracts)", () => {
  expect(readFileSync(CONTRACT_PATH, "utf8")).toBe(contractText());
});
```

```yaml
# ci.yml: fail the PR on a breaking change, unless someone labelled it on purpose
- name: Breaking API changes
  if: github.event_name == 'pull_request' && !contains(github.event.pull_request.labels.*.name, 'breaking-change')
  run: pnpm exec autocatalog check . --base-ref origin/${{ github.base_ref }} --format github
```

The test catches drift: a route changed and nobody regenerated the file. The gate catches breakage: a removed field or a newly required input. A deliberate break still ships, but only with a `breaking-change` label, so it is a decision someone made rather than an accident. Any OpenAPI diff tool works for the gate.

### Non-production accounts and seeded data

When you design your API, consider the developer experience for teams who will call it. Provide non-production (sandbox) accounts pre-populated with realistic example data (customers in different states, orders in various statuses, and some deliberate error cases) so teams can call your API without a setup script. Tutorials, API explorers, and SDK examples become easier to follow, and the time to first successful integration drops.

When we evaluated payment providers, some offered to pre-populate our non-production account with realistic data. We could explore queries and integrate with our UI right away, instead of working out how to create “good enough” test data first. The inspect-and-adapt loop was shorter and the experience was better: we did not have to think about setup, and they demonstrated the value rather than describing it.

Pair this with the sandbox and mocking patterns from [Testing External Infrastructure](../testing-external-services), so both you and your customers can trigger deterministic success and failure cases while developing and testing.

---

## Security Checklist

### Authentication

```typescript
// Middleware: Verify JWT and add user to context
const authMiddleware = os.$context<AppContext>().middleware(async ({ context, next }) => {
  const { requestId, req } = context;
  const token = req.headers.get('authorization')?.replace('Bearer ', '');

  if (!token) {
    logger.warn("Missing authorization token");
    throw new ORPCError("UNAUTHORIZED", {
      status: 401,
      data: createErrorResponse("UNAUTHORIZED", "Missing authorization token", requestId),
    });
  }

  let user: NonNullable<AppContext["user"]>;
  try {
    const payload = jwt.verify(token, config.JWT_SECRET);
    // Map JWT payload to typed user (jwt.verify can return string or JwtPayload)
    if (typeof payload !== 'object' || payload === null) {
      throw new Error('Invalid payload');
    }
    user = {
      id: String((payload as any).sub ?? (payload as any).id),
      email: String((payload as any).email ?? ''),
      role: String((payload as any).role ?? 'user'),
    };
  } catch {
    logger.warn("Invalid or expired token");
    throw new ORPCError("UNAUTHORIZED", {
      status: 401,
      data: createErrorResponse("UNAUTHORIZED", "Invalid or expired token", requestId),
    });
  }

  return next({ context: { user } });
});
```

### Authorization

```typescript
function requireRole(allowedRoles: string[]) {
  return os.$context<AppContext>().middleware(async ({ context, next }) => {
    const { requestId, user } = context;
    // Guard: ensure user exists (authMiddleware should have set it)
    if (!user) {
      throw new ORPCError("UNAUTHORIZED", {
        status: 401,
        data: createErrorResponse("UNAUTHORIZED", "Authentication required", requestId),
      });
    }
    if (!allowedRoles.includes(user.role)) {
      logger.warn({ userId: user.id, requiredRoles: allowedRoles }, "Forbidden: insufficient permissions");
      throw new ORPCError("FORBIDDEN", {
        status: 403,
        data: createErrorResponse("FORBIDDEN", "Insufficient permissions", requestId),
      });
    }
    return next();
  });
}

// Usage
export const deleteUser = os.$context<AppContext>()
  .use(requireRole(['admin']))
  .input(z.object({ userId: z.string().uuid() }))
  .handler(async ({ input, context }) => {
    // Only admins reach here
  });
```

### Rate Limiting

```typescript
import { rateLimit } from 'your-rate-limiter';
import type { ResponseHeadersPluginContext } from '@orpc/server/plugins';

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max: 5,  // 5 attempts per window
  keyGenerator: (req) => req.ip,  // Rate limit by IP
  handler: (req, context) => {
    const { requestId, resHeaders } = context as AppContext & ResponseHeadersPluginContext;
    resHeaders?.set("Retry-After", "900");  // 15 minutes in seconds
    throw new ORPCError("TOO_MANY_REQUESTS", {
      status: 429,
      data: createErrorResponse(
        "TOO_MANY_REQUESTS",
        "Too many login attempts. Try again later.",
        requestId,
        { retryAfter: 900 }
      ),
    });
  },
});
```

### Input Validation (Defense in Depth)

Even with Zod, add specific checks for sensitive operations:

```typescript
const TransferInput = z.object({
  fromAccount: z.string().uuid(),
  toAccount: z.string().uuid(),
  amount: z.number().positive().max(10000),  // Hard limit
}).refine(
  data => data.fromAccount !== data.toAccount,
  { message: "Cannot transfer to same account" }
);
```

### Security Headers

Add these headers to all responses (via middleware):

```typescript
const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-XSS-Protection": "0",  // Disabled; use CSP instead
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy": "default-src 'self'",
};
```

> **CSRF Note**: If using cookie-based authentication, implement CSRF protection (double-submit cookie, synchronizer tokens, or SameSite cookies).

### Health Endpoint Security

Health endpoints should be unauthenticated (so orchestrators can probe them) but not publicly exposed:

```typescript
// Option 1: Network-level protection (preferred)
// - Health endpoints on internal port (e.g., :9090)
// - Main API on public port (e.g., :8080)
// - Kubernetes/load balancer only accesses internal port

// Option 2: Path-based protection via ingress
// Nginx/ALB rules: only allow /health, /ready from internal IPs
```

---

## Pagination: Cursor vs Offset

For list endpoints, prefer **cursor-based pagination** for stable results:

```typescript
const ListUsersInput = z.object({
  cursor: z.string().optional(),  // Opaque cursor from previous response
  limit: z.number().int().min(1).max(100).default(20),
});

const ListUsersOutput = z.object({
  users: z.array(UserResponse),
  nextCursor: z.string().nullable(),  // null = no more results
  hasMore: z.boolean(),
});

// Cursor is typically: base64(JSON.stringify({ id: lastItem.id, createdAt: lastItem.createdAt }))
```

The cursor is keyset: the sort key of the last row sent. The next page asks for rows after it, ordered by the same key with the id as a tie-breaker:

```typescript
const Position = z.object({ at: z.number().int().nonnegative(), id: Uuid });

const encodeCursor = (last: Course) =>
  Buffer.from(JSON.stringify({ at: last.createdAt.getTime(), id: last.id })).toString("base64url");

const decodeCursor = (cursor: string) => {
  try {
    return Position.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
};

// In the use case
const after = args.cursor === undefined ? undefined : decodeCursor(args.cursor);
if (args.cursor !== undefined && after === undefined) {
  return err(new InvalidCursor({ cursor: args.cursor }));  // → 400 VALIDATION_FAILED on "cursor"
}

const limit = Math.min(args.limit ?? 25, 100);
// Fetch one extra: if it comes back, there is a next page. No count query.
const rows = await deps.listCourses({ after, limit: limit + 1 });
const page = rows.slice(0, limit);
const last = page.at(-1);
return ok({
  courses: page,
  nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
  hasMore: rows.length > limit,
});

// In the store: WHERE (created_at, id) > ($at, $id) ORDER BY created_at, id LIMIT $limit
```

- **Keep the cursor opaque.** Clients send it back as it came. You can change how you page without breaking them.
- **A cursor you did not issue is a 400**, not a 500 and not an empty page. Validate it like any other input.
- **Cap the limit.** A default and a maximum, enforced on the server.
- **Only `nextCursor: null` means the end.** Tell clients a short page is not the last one. A client that stops early works on test data and silently misses rows in production.

**Why cursor over offset?**
- Offset skips items if data changes between pages
- Cursor gives stable, reproducible results
- Better performance (no `OFFSET` scan in DB)

---

## Caching: ETags and Cache-Control

For read-heavy endpoints, implement HTTP caching:

```typescript
.handler(async ({ input, context }) => {
  const { req } = context as AppContext;
  const user = await deps.db.findUser(input.userId);

  // Generate ETag from content hash
  // Note: MD5 is fine here - ETags are for cache validation, not security.
  // Use SHA-256 if you prefer, but it's slower and overkill for this use case.
  // Warning: JSON.stringify isn't order-stable - use a stable stringify library
  // (e.g., fast-json-stable-stringify) or hash a canonical field like `updatedAt`.
  const etag = `"${crypto.createHash('md5').update(JSON.stringify(user)).digest('hex')}"`;

  // Check if client has current version
  const clientEtag = req.headers.get('if-none-match');
  if (clientEtag === etag) {
    return new Response(null, { status: 304 });  // Not Modified
  }

  return new Response(JSON.stringify(user), {
    headers: {
      'ETag': etag,
      'Cache-Control': 'private, max-age=60',  // Cache for 60s
    },
  });
});
```

> **Framework note**: This example returns raw `Response` objects, which works in fetch-style handlers. In RPC frameworks that expect data returns, use framework-specific response helpers to set headers instead.

**Authenticated responses need `Vary: Authorization`.** The body depends on who asked. Without `Vary`, a shared cache can hand one caller's answer to another. When the data must always be fresh, send `private, no-cache`: the browser may store it but must revalidate before using it.

```typescript
// Middleware, on every response. Helmet does not set Cache-Control.
response.set("Cache-Control", "private, no-cache");
response.vary("Authorization");
```

### ETags for Writes: If-Match

ETags also stop lost updates. Two clients read version 5. Both save. Without a check, the second save silently overwrites the first.

Send the ETag on every read **and** every write, and require it back as `If-Match` on `PUT` and `PATCH`:

```typescript
// ❌ If-Match optional: a client that forgets it overwrites whatever is there
const ifVersion = input["if-match"];  // undefined → save anyway

// ✅ If-Match required: no header is 428, a stale one is 412
const requireIfMatch = (ifVersion: string | undefined): string => {
  if (ifVersion === undefined) {
    throw new ApiProblem({
      status: 428,
      code: "PRECONDITION_REQUIRED",
      message: "Send the ETag from your last read of this course as If-Match",
    });
  }
  return ifVersion;
};

// If-Match compares strongly (RFC 9110): a weak tag never matches
const IfMatch = z
  .string()
  .regex(/^(W\/)?"\d+"$/, "must be the ETag from your last read of this course")
  .transform((tag) => (tag.startsWith("W/") ? "weak" : tag.slice(1, -1)));
```

The store does the comparison inside the write: update only where the stored version equals `ifVersion`. No row updated means someone saved first, which answers `412` with a code like `COURSE_CHANGED`. The client fetches again, reapplies its change, and retries. Every save sets the new `ETag`, so the client can save again without another read.

- **428 vs 412**: 428 Precondition Required ([RFC 6585](https://www.rfc-editor.org/rfc/rfc6585)) means "you forgot the header". 412 Precondition Failed means "your copy is stale". Different fixes, so different statuses.
- **Weak ETags never match `If-Match`.** A weak tag (`W/"5"`) says "equivalent", not "identical". Strong comparison is the rule, so treat it as a version that does not exist.
- **A version column beats a content hash** for writes. The worked example uses the record's `updatedAt` in milliseconds.

The worked example's [Lost updates: ETag and If-Match](https://jagreehal.github.io/production-api-design-patterns/http/lost-updates-etag-and-if-match/) walks through the full flow.

| Header | Use Case |
|--------|----------|
| `Cache-Control: private` | User-specific data (cached by browser only) |
| `Cache-Control: public` | Shared data (CDN can cache) |
| `Cache-Control: no-store` | Sensitive data (never cache) |
| `ETag` | Content-based validation |
| `Last-Modified` | Time-based validation |

---

## API Versioning

**Recommended: Evolve without versions.** Add fields, don't remove or rename them. Use feature flags for breaking changes.

When you must version:

```typescript
// Option 1: URL path (most explicit)
// /v1/users, /v2/users
app.use("/v1", routerV1);
app.use("/v2", routerV2);

// Option 2: Header-based (cleaner URLs)
// Accept: application/vnd.myapi.v2+json
app.use((req, next) => {
  const version = req.headers.get('accept')?.match(/vnd\.myapi\.v(\d+)/)?.[1] ?? '1';
  req.apiVersion = parseInt(version);
  return next();
});
```

> **Avoid query parameter versioning** (`?version=2`). It's harder to cache and route.

---

## Route File Organization

As APIs grow, how you organize files matters more. The patterns from [Functions Over Classes](..//functions) apply here: "Group only when functions genuinely travel together (often at boundaries: routers)."

### One File Per Route

Each route gets its own file with co-located tests:

```
routes/
├── posts/
│   ├── get-post.ts           # Single route
│   ├── get-post.test.ts      # Its tests
│   ├── list-posts.ts
│   ├── list-posts.test.ts
│   ├── create-post.ts
│   ├── create-post.test.ts
│   ├── index.ts              # Composes into postsRouter
│   └── schemas.ts            # Shared Zod schemas
├── users/
│   └── ...
└── index.ts                  # Composes into apiRouter
```

**Why one file per route?**

- Easy to find: action + resource = filename (`get-post.ts`)
- Easy to test: each route tested in isolation
- Easy to review: PRs touch specific files, not a monolith
- Easy to delete: remove file and its test

### Naming Conventions

| Level | Convention | Example |
|-------|------------|---------|
| URL paths | Plural nouns | `/api/v1/posts`, `/api/v1/users` |
| File names | kebab-case, action-resource | `get-post.ts`, `list-users.ts` |
| Factory functions | camelCase, create prefix | `createGetPost`, `createListUsers` |
| Router keys | camelCase, action + resource | `getPost`, `listUsers` |

### Route File Template

Each route follows the `fn(args, deps)` pattern for testability:

```typescript
// routes/posts/get-post.ts
import { os, ORPCError } from "@orpc/server";
import { z } from "zod";
import { PostResponse } from "./schemas";
import type { PostRepository } from "./types";

// Input schema
const GetPostInput = z.object({
  postId: z.string().uuid(),
});

// Dependencies: Declare exactly what this route needs
type GetPostDeps = {
  postRepo: PostRepository;
};

// Factory: Returns configured route with injected deps
export function createGetPost({ deps }: { deps: GetPostDeps }) {
  return os
    .input(GetPostInput)
    .output(PostResponse)
    .handler(async ({ input }) => {
      const post = await deps.postRepo.findById({ id: input.postId });
      if (!post) {
        throw new ORPCError("NOT_FOUND", {
          status: 404,
          message: `Post ${input.postId} not found`,
        });
      }
      return post;
    });
}

export type { GetPostDeps };
```

### Composition at Boundaries

Routes compose upward through `index.ts` files:

```typescript
// routes/posts/index.ts
import { createGetPost } from "./get-post";
import { createListPosts } from "./list-posts";
import { createCreatePost } from "./create-post";

type PostsRouterDeps = {
  postRepo: PostRepository;
};

export function createPostsRouter({ deps }: { deps: PostsRouterDeps }) {
  return {
    getPost: createGetPost({ deps }),
    listPosts: createListPosts({ deps }),
    createPost: createCreatePost({ deps }),
  };
}
```

```typescript
// routes/index.ts
import { createPostsRouter } from "./posts";
import { createUsersRouter } from "./users";

export function createApiRouter({ deps }: { deps: ApiRouterDeps }) {
  return {
    posts: createPostsRouter({ deps }),
    users: createUsersRouter({ deps }),
  };
}
```

### Co-Located Tests

Each route file has a test file next to it:

```typescript
// routes/posts/get-post.test.ts
import { describe, it, expect } from "vitest";
import { call, ORPCError } from "@orpc/server";
import { mock } from "vitest-mock-extended";
import { createGetPost, type GetPostDeps } from "./get-post";

describe("getPost", () => {
  const postId = "550e8400-e29b-41d4-a716-446655440000";  // Valid UUID

  it("returns post when found", async () => {
    const deps = mock<GetPostDeps>();
    deps.postRepo.findById.mockResolvedValue({ id: postId, title: "Test" });

    const getPost = createGetPost({ deps });
    const result = await call(getPost, { postId });

    expect(result.title).toBe("Test");
  });

  it("throws NOT_FOUND when post missing", async () => {
    const deps = mock<GetPostDeps>();
    deps.postRepo.findById.mockResolvedValue(null);

    const getPost = createGetPost({ deps });

    await expect(call(getPost, { postId }))
      .rejects.toThrow(ORPCError);
  });
});
```

**Benefits of co-location:**

- Find tests instantly (same directory)
- Delete route = delete tests (no orphans)
- PRs show implementation + tests together
- Minimal mock setup (only deps this route needs)

### When to Split vs Combine

**One file per route when:**

- Routes have different dependencies
- Routes are tested independently
- Team navigates by feature/action

**Combine routes when:**

- Trivial routes (health checks)
- Routes share all logic
- File count becomes overwhelming (rare)

> **Reference**: The [orpc-cookbook example 16](https://github.com/jagreehal/orpc-cookbook/tree/main/examples/16_route_naming_composition) demonstrates this pattern with a complete posts/users API.

---

## Testing API Handlers

The `fn(args, deps)` pattern keeps testing straightforward. With explicit dependencies, you inject mocks without `vi.mock` magic.

### Critical Rules

🚨 **Test names describe outcomes, not actions.** "returns user when ID exists" not "test getUser". The name is the specification.

🚨 **Assert specific values, not types.** `expect(result).toEqual({ id: 1, name: "Alice" })` not `expect(result).toBeDefined()`.

🚨 **One concept per test.** Each test verifies one behavior. If you need "and" in your test name, split it.

🚨 **Bugs cluster together.** When you find one bug, test related scenarios.

### Test Naming Pattern

**Pattern:** `[outcome] when [condition]`

```typescript
// ✅ GOOD - Clear outcome and condition
it("returns user when ID exists", async () => { /* ... */ });
it("throws NOT_FOUND when user ID does not exist", async () => { /* ... */ });
it("throws CONFLICT when email already exists", async () => { /* ... */ });

// ❌ BAD - Vague, doesn't describe outcome
it("test getUser", async () => { /* ... */ });
it("should work", async () => { /* ... */ });
it("handles edge cases", async () => { /* ... */ });
```

### Unit Testing Routes with DI

Because routes use factory functions with explicit deps, mocking is simple:

```typescript
import { describe, it, expect, beforeEach } from "vitest";
import { call, ORPCError } from "@orpc/server";
import { mock } from "vitest-mock-extended";
import { createGetUser, type GetUserDeps } from "./get-user";

describe("getUser", () => {
  const userId = "550e8400-e29b-41d4-a716-446655440000";

  it("returns user when ID exists", async () => {
    // Arrange: Create mock deps
    const deps = mock<GetUserDeps>();
    deps.userRepo.findById.mockResolvedValue({
      id: userId,
      name: "Alice",
      email: "alice@example.com",
    });

    // Act: Create route with mock deps and call it
    const getUser = createGetUser({ deps });
    const result = await call(getUser, { userId });

    // Assert: Verify specific values
    expect(result).toEqual({
      id: userId,
      name: "Alice",
      email: "alice@example.com",
    });
  });

  it("throws NOT_FOUND when user does not exist", async () => {
    const deps = mock<GetUserDeps>();
    deps.userRepo.findById.mockResolvedValue(null);

    const getUser = createGetUser({ deps });

    try {
      await call(getUser, { userId });
      expect.fail("Should have thrown NOT_FOUND");
    } catch (error) {
      expect(error).toBeInstanceOf(ORPCError);
      // Assert code (always available on ORPCError)
      expect((error as ORPCError).code).toBe("NOT_FOUND");
      // Check status via the official accessor (varies by framework version)
      // Some versions use error.status, others error.data?.status
      expect((error as ORPCError).status).toBe(404);
    }
  });
});
```

**Why this works:**

- No `vi.mock` path coupling. Refactor freely
- No hoisting magic. Clear execution order
- No global state. Tests are isolated
- Type-safe mocks. `mock<GetUserDeps>()` enforces the interface

### Integration Testing

Unit tests mock dependencies. Integration tests verify the full stack:

```typescript
describe("UserRepository (Integration)", () => {
  let repo: UserRepository;
  let client: DatabaseClient;

  beforeEach(async () => {
    // Use in-memory database for speed and isolation
    client = createClient({ url: ":memory:" });
    await client.execute(`CREATE TABLE users (...)`);
    repo = createUserRepository(client);
  });

  it("returns created user when found by ID", async () => {
    const created = await repo.create({
      name: "John",
      email: "john@example.com",
    });

    const found = await repo.findById({ id: created.id });

    expect(found).toEqual(created);
  });

  it("enforces unique email constraint", async () => {
    await repo.create({ name: "First", email: "test@example.com" });

    await expect(
      repo.create({ name: "Second", email: "test@example.com" })
    ).rejects.toThrow();
  });
});
```

### Edge Cases Checklist

When testing, systematically consider:

| Input Type | Edge Cases |
|------------|------------|
| Strings | Empty `""`, whitespace `"   "`, very long, Unicode/emojis |
| Numbers | Zero, negative, MAX_SAFE_INTEGER, decimals |
| IDs | Invalid format, non-existent, null |
| Collections | Empty `[]`, single item, duplicates |
| Domain | Email with `+`, duplicate emails, format violations |

### Database Guardrails

Prevent accidental production database access in tests:

```typescript
// vitest.setup.ts
if (
  process.env.DATABASE_URL &&
  !process.env.DATABASE_URL.includes("localhost") &&
  !process.env.DATABASE_URL.includes(":memory:")
) {
  throw new Error(
    `Tests must use localhost or in-memory database. Got: ${process.env.DATABASE_URL}`
  );
}
```

### The Testing Pyramid

| Test Type | Database | Speed | Use For |
|-----------|----------|-------|---------|
| Unit | Mock | Fast (ms) | Business logic, error paths, edge cases |
| Integration | Real (localhost) | Slower (s) | Database queries, constraints, full workflows |

> **Reference**: The [orpc-cookbook example 11](https://github.com/jagreehal/orpc-cookbook/tree/main/examples/11_testing) provides complete testing examples with vitest-mock-extended and comprehensive edge case coverage.

---

## The Complete Handler Pattern

This example puts every pattern together:

```typescript
import { os, ORPCError } from "@orpc/server";
import { z } from "zod";
import { trace } from "./observability";
import { ok, err, type AsyncResult } from "./result";

// ─────────────────────────────────────────────────────────────
// Schemas: Define input/output at the boundary
// ─────────────────────────────────────────────────────────────

// Domain input only - idempotency key comes from Idempotency-Key header
const CreateOrderInput = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive().max(100),
});

const OrderResponse = z.object({
  id: z.string().uuid(),
  productId: z.string().uuid(),
  quantity: z.number(),
  total: z.number(),
  status: z.enum(["pending", "confirmed", "shipped"]),
});

// ─────────────────────────────────────────────────────────────
// Business Logic: fn(args, deps) → Result, wrapped with trace()
// ─────────────────────────────────────────────────────────────

type OrderError = { type: 'OUT_OF_STOCK' } | { type: 'INVALID_PRODUCT' } | { type: 'DB_ERROR' };

const createOrderWorkflow = trace(
  { name: "createOrderWorkflow" },
  async (
    args: { productId: string; quantity: number; userId: string },
    deps: OrderDeps
  ): AsyncResult<Order, OrderError> => {
    const product = await deps.db.findProduct(args.productId);
    if (!product) return err({ type: 'INVALID_PRODUCT' });
    if (product.stock < args.quantity) return err({ type: 'OUT_OF_STOCK' });

    const order = await deps.db.createOrder({
      id: crypto.randomUUID(),
      ...args,
      total: product.price * args.quantity,
      status: 'pending',
    });

    return ok(order);
  }
);

// ─────────────────────────────────────────────────────────────
// Handler: Thin translation layer (HTTP ↔ domain)
// ─────────────────────────────────────────────────────────────

export const createOrder = os.$context<AppContext>()
  .use(authMiddleware)              // 1. Authentication
  .use(rateLimiter)                 // 2. Rate limiting
  .input(CreateOrderInput)          // 3. Input validation (Zod)
  .output(OrderResponse)            // 4. Output validation (strips extra fields)
  .handler(async ({ input, context }) => {
    const { requestId, user, req } = context as AppContext;

    // 5. Reject during shutdown (503)
    if (isShuttingDown) {
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        status: 503,
        data: createErrorResponse("SERVICE_UNAVAILABLE", "Server is shutting down", requestId),
      });
    }

    // 6. Get idempotency key from header (not body)
    const idempotencyKey = req.headers.get('idempotency-key');
    if (!idempotencyKey) {
      throw new ORPCError("MISSING_IDEMPOTENCY_KEY", {
        status: 400,
        data: createErrorResponse("MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header required", requestId),
      });
    }

    // 7. Claim the key atomically (prevent duplicate orders on concurrent retries)
    const claimed = await deps.idempotencyStore.claim(idempotencyKey, { ttl: 86400 });
    if (!claimed) {
      const cached = await deps.idempotencyStore.get(idempotencyKey);
      if (cached?.response) {
        logger.info({ idempotencyKey }, "Returning cached response");
        return cached.response;
      }
      throw new ORPCError("CONFLICT", { status: 409, message: "A request with this Idempotency-Key is still in progress" });
    }

    // 8. Call business logic (traced, returns Result)
    logger.info({ userId: user.id, productId: input.productId }, "Creating order");
    const result = await createOrderWorkflow(
      { ...input, userId: user.id },
      deps
    );

    // 9. Map Result to HTTP with consistent error envelope
    if (!result.ok) {
      logger.warn({ error: result.error }, "Order creation failed");
      await deps.idempotencyStore.release(idempotencyKey);  // Let the client retry
      throw new ORPCError(result.error, {
        status: errorToStatus[result.error] ?? 500,
        data: createErrorResponse(result.error, errorMessages[result.error], requestId),
      });
    }

    // 10. Cache successful response for idempotency
    await deps.idempotencyStore.set(idempotencyKey, {
      response: result.value,
      createdAt: new Date(),
    }, { ttl: 86400 });

    logger.info({ orderId: result.value.id }, "Order created");

    // 11. Return (output schema validates and strips extra fields)
    return result.value;
  });
```

---

## The Rules

1. **Handlers are translation layers.** HTTP in, call business logic, HTTP out. No business logic in handlers.

2. **Validate input at the boundary.** Let the framework do it with Zod schemas.

3. **Define output schemas.** Control what goes out, prevent data leaks.

4. **Consistent error envelopes.** Same shape for all errors: RFC 9457 Problem Details with a stable `code` and request ID. Malformed JSON is a 400.

5. **Two health endpoints.** Liveness (process alive) and readiness (can handle traffic, returns 503 when not).

6. **Graceful shutdown.** Finish in-flight requests before exiting.

7. **Idempotency for mutations.** Use idempotency keys for POST/PUT to prevent duplicates on retry.

8. **Context carries data, not infrastructure.** Request ID (the trace id) and user travel in context. The logger is imported, and trace correlation comes from the active span.

9. **Document automatically.** OpenAPI generated from code and committed. A test fails on drift; CI fails on breaking changes.

10. **Require If-Match on updates.** ETag on every read and write; no `If-Match` is 428, a stale one is 412.

---

## The Full Architecture

```text
┌─────────────────────────────────────────────────────────────┐
│  HTTP Layer                                                  │
│  - Middleware: auth, rate limiting, CORS                    │
│  - Input validation (Zod via framework)                     │
│  - Health endpoints: /health, /ready                        │
│  - Graceful shutdown handling                               │
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│  Handlers (thin)                                            │
│  - Receive validated input                                  │
│  - Call business functions with deps                        │
│  - Map Result to HTTP response                              │
│  - Output validation (strips sensitive fields)              │
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│  Business Logic                                             │
│  - fn(args, deps): Result                                   │
│  - Composed with createWorkflow()                           │
│  - Resilience: retry, timeout, circuit breaker             │
│  - Observability: trace() wrapper                           │
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│  Infrastructure                                             │
│  - Database clients                                         │
│  - HTTP clients                                             │
│  - Injected as dependencies                                 │
└─────────────────────────────────────────────────────────────┘
```

---

## What We've Built

Across these patterns, you've built a complete TypeScript application architecture:

1. **[Testing drives design](..//testing)**: Testability revealed the need for explicit deps
2. **[Functions over classes](..//functions)**: `fn(args, deps)` pattern
3. **[Validation at the boundary](..//validation)**: Zod schemas, branded types
4. **[Typed errors](..//errors)**: Result types, railway-oriented programming
5. **[Observability](..//opentelemetry)**: `trace()` wrapper, structured logging
6. **[Resilience](..//resilience)**: Retry, timeout, circuit breaker at workflow level
7. **[Configuration](..//configuration)**: Validate at startup, secrets in memory
8. **[API design](..//api)**: This pattern: handlers, health checks, security

Each pattern builds on the one before it.

---

## Quick Reference

| Concern | Pattern | Where |
|---------|---------|-------|
| Input validation | Zod schemas | Framework boundary |
| Output validation | Response schemas | Framework boundary |
| Error handling | Result → ORPCError | Handler |
| Error format | RFC 9457 Problem Details + stable `code` | All error responses |
| Authentication | Middleware | Before handler |
| Authorization | Role checks | Middleware or handler |
| Rate limiting | Middleware + Retry-After | Before handler |
| Idempotency | Idempotency-Key header | Create/mutate endpoints |
| Pagination | Cursor-based | List endpoints |
| Caching | ETag, Cache-Control, Vary: Authorization | GET endpoints |
| Lost updates | ETag + required If-Match (428/412) | PUT/PATCH endpoints |
| Logging | Module-singleton pino logger, trace ids via instrumentation | Imported |
| Tracing | OpenTelemetry | Context + trace() |
| Health | /health (200), /ready (200/503) | Dedicated endpoints |
| Shutdown | SIGTERM + Promise.race | Process level |
| Security headers | X-Content-Type-Options, CSP, etc. | Middleware |
| Documentation | OpenAPI | Generated from code |
| Versioning | Evolve without versions (preferred) | URL or header |
| Route organization | One file per route + co-located tests | routes/ directory |

---

## What's Next

You now have the complete application architecture. Patterns only help when you enforce them, especially when AI generates some of your code.

---

*Next: [Enforcing Patterns with TypeScript](..//typescript-config). Compile-time enforcement.*
