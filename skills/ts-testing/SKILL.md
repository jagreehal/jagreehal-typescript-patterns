---
name: ts-testing
description: "Use when writing unit or integration tests for TypeScript functions following the fn(args, deps) pattern."
---

To check whether these tests would catch a real fault (mutation testing, property-based testing), see ts-test-quality. For React component tests and stories, see ts-react.

## Core Pattern: `fn(args, deps)`

Design every function to receive its dependencies as an explicit second argument. You no longer need `vi.mock`, and you avoid hoisting surprises, global state, and path coupling.

```typescript
type CreateUserDeps = {
  db: { save: (user: Omit<User, 'id'>) => Promise<User> };
  mailer: { sendWelcome: (user: User) => Promise<void> };
};

async function createUser(
  args: { name: string; email: string },
  deps: CreateUserDeps
): Promise<User> {
  const user = await deps.db.save(args);
  await deps.mailer.sendWelcome(user);
  return user;
}
```

## Mocking with vitest-mock-extended

Always prefer `mockDeep<T>()` (or `mock<T>()` when every dep is a top-level function) over hand-rolled mocks. They stay type-safe: if the interface changes, tests fail at compile time. `mock<T>()` is shallow: with nested deps like `deps.db.save` it types `save` as a plain function and leaves it `undefined` at runtime.

```typescript
import { mockDeep } from 'vitest-mock-extended';

const deps = mockDeep<CreateUserDeps>();
deps.db.save.mockResolvedValue(mockUser);
```

For Prisma, use `mockDeep` to handle the nested fluent API:

```typescript
import { mockDeep } from 'vitest-mock-extended';

function createMockPrisma() {
  const mockPrisma = mockDeep<PrismaClient>();
  mockPrisma.$transaction.mockImplementation(async (cb) => cb(mockPrisma));
  return mockPrisma;
}
```

## Arrange-Act-Assert

Structure every test with explicit AAA comments:

```typescript
it('creates a user and sends welcome email', async () => {
  // Arrange
  const mockUser = { id: '1', name: 'Alice', email: 'alice@test.com' };
  const deps = mockDeep<CreateUserDeps>();
  deps.db.save.mockResolvedValue(mockUser);

  // Act
  const result = await createUser({ name: 'Alice', email: 'alice@test.com' }, deps);

  // Assert
  expect(result).toEqual(mockUser);
  expect(deps.mailer.sendWelcome).toHaveBeenCalledWith(mockUser);
});
```

If Arrange grows large, the test is too complex. If Assert has unrelated checks, split the test.

## Don't Assert on Logs

Assert outcomes: what the function returns, persists, sends or throws. Don't assert that a log line was written.

```typescript
// Wrong: pins wording and level, passes when behaviour is wrong
expect(logger.warn).toHaveBeenCalledWith({ code: 'INSUFFICIENT_FUNDS' }, 'Payment rejected');

// Right: the behaviour the caller depends on
expect(result).toEqual(err({ type: 'INSUFFICIENT_FUNDS' }));
expect(deps.db.savePayment).not.toHaveBeenCalled();
```

The logger is a module import, not a dep (see ts-functions), so there's nothing to mock. Run tests with the logger silent (`level: 'silent'` from the vitest setup file) to keep output readable.

Some telemetry is a contract because something reads it: span status (sampling keeps ERROR traces), span names, key span attributes, and metric names (dashboards and alerts). Test those few with autotel's trace collector, on the paths that matter:

```typescript
import { createTraceCollector } from 'autotel/testing';

it('marks a rejected payment so sampling keeps the trace', async () => {
  // Arrange
  const collector = createTraceCollector();
  const deps = mockDeep<ChargeDeps>();
  deps.provider.charge.mockResolvedValue({ ok: false, code: 'card_declined' });

  // Act
  await charge({ orderId: 'o_1' }, deps);

  // Assert
  const span = collector.expectSpan('payment.charge');
  expect(span.status.code).toBe(2); // ERROR
  expect(span.attributes['order.id']).toBe('o_1');
});
```

What must never reach telemetry (card numbers, emails, tokens) is checked system-wide, by scanning what an end-to-end run exported, not per function.

## Avoiding vi.mock

Never use `vi.mock` for application code (services, repositories, business functions). It introduces path coupling, hoisting magic, global state, and type erosion via casts.

Use `vi.mock` only when you cannot inject: third-party libraries that call `Date`/`crypto` internally, platform APIs in code you do not control, or legacy code you cannot modify.

For dates, randomness, and IDs, pass them as optional args with production defaults:

```typescript
function createOrder(args: { customerId: string; timestamp?: Date }, deps: Deps) {
  const createdAt = args.timestamp ?? new Date();
  // ...
}
```

## Database Testing Guardrails

### File conventions

- Unit tests: `*.test.ts`: mock deps, run in milliseconds.
- Integration tests: `*.test.int.ts`: real localhost DB, run in seconds.

### Never hit production

Add a setup file that throws before any test if `DATABASE_URL` does not point to localhost:

```typescript
// vitest.setup.ts (referenced in vitest.config.ts setupFiles)
if (!process.env.DATABASE_URL?.startsWith('postgresql://test:test@localhost')) {
  throw new Error(`Tests must use localhost database. Got: ${process.env.DATABASE_URL}`);
}
```

Load `.env.test` in vitest.config.ts via `dotenv.config({ path: '.env.test', override: true })`.

### Integration test data

Use Faker stubs to generate unique data per test so tests run in parallel without cleanup:

```typescript
export async function createTestCustomer(overrides: Partial<Customer> = {}) {
  return prisma.customer.create({
    data: {
      email: overrides.email ?? faker.internet.email(),
      name: overrides.name ?? faker.person.fullName(),
    },
  });
}
```

## Assert Content, Not Success

A status of 200, an empty `errors` array, and a value that passes its schema can all describe nothing happening. Each of these passed review and shipped broken:

| What the test checked | What production did |
|---|---|
| The webhook returned 200 | The work after the 200 never ran |
| The query returned no errors | It returned `[]`: the backend had no data |
| The generated card passed its schema | Its table had headers and no rows |

When the scenario has data, assert the data arrived: row counts, the posted message's content, the record in the store. Make the empty case its own scenario, so an empty result is a decision rather than an accident.

## Make Platform APIs Dependencies

Ambient platform APIs (`waitUntil`, request context, timers, `fetch` to a webhook) are dependencies like any other. Read them once at the entry point and pass them in. A test then passes a fake and asserts it was used:

```typescript
// Entry: read the platform's waitUntil while the request context exists
export default (request: Request) => handleSlackEvent({ request }, { waitUntil: getWaitUntil() });

// Test: the work is handed over, not dropped
const handedOver: Promise<unknown>[] = [];
const response = await handleSlackEvent({ request: signedMention() }, { waitUntil: (task) => handedOver.push(task) });
expect(response.status).toBe(200);
expect(handedOver).toHaveLength(1);
await Promise.all(handedOver);
expect(posted).toHaveLength(2);
```

A lookup buried deep in the code (`waitUntil` from `@vercel/functions`, which reads AsyncLocalStorage) can quietly do nothing when the context is lost, and no test sees it.

## Test the Entry Point You Deploy

Tests that start the long-running Node server do not exercise the serverless entry (`api/index.ts`, the bundled handler) or its lifecycle: a frozen process, batched exporters, a missing request context. Give the deployed entry its own test or smoke check.

## Smoke Test the Deploy

After each deploy, run one script that checks what a person would see, end to end, and fails loudly:

1. Auth refuses a request without credentials.
2. A few marked business requests succeed and fail as intended.
3. Every one of them reaches the telemetry backend.
4. Each integration (webhooks, bots) answers a correctly signed request.
5. Optionally, one expensive end-to-end path (a model call) returns real data.

Keep it a script in the repo (`pnpm smoke:prod`), not a checklist in someone's head.

## Rules

1. Every function under test must accept `(args, deps)`, with no hidden imports of anything a test needs to control. The logger and tracer are the exception: imported, never asserted on.
2. Use `mock<T>()` / `mockDeep<T>()` from vitest-mock-extended for all mocks.
3. Never use `vi.mock` for application code.
4. Always comment `// Arrange`, `// Act`, `// Assert` in tests.
5. Integration tests must have the `.test.int.ts` suffix.
6. Database guardrail in `vitest.setup.ts` is mandatory, with no exceptions.
7. Use Faker for integration test data; avoid hand-crafted UUIDs.
8. Never assert on log calls. Test telemetry only where something reads it (span status, names, key attributes, metric names), with the trace collector.
9. Assert content, not success: when data exists, check the rows, the message, the record. `[]`, `errors: []` and a 200 are not passes on their own.
10. Platform APIs (`waitUntil`, request context, webhooks) are deps, read once at the entry point, so a test can assert they were used.
11. Test or smoke-check the entry point you deploy, not only the dev server.
12. Run a smoke script after every deploy that checks arrival end to end.
