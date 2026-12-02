---
title: Validation at the Boundary
description: A three-layer approach to validation, boundary parsing, invariant construction, and domain rules, that balances correctness with maintainability.
---

*Previously: [Functions Over Classes](..//functions). We established `fn(args, deps)` as our core pattern.*

---

## The Core Tension

Two forces pull in opposite directions:

**Correctness & Safety.** Functions should behave correctly no matter who calls them. Validate everything, trust nothing.

**Clarity & Maintainability.** Validation logic should not be duplicated or drift over time. Code should be readable.

If you only validate at boundaries, bugs appear when someone forgets. If you validate inside every function, logic scatters and diverges:

```typescript
// createUser
if (!args.email.includes('@')) throw new Error('Invalid email');

// updateUser (different developer, different day)
if (!args.email.match(/^[^@]+@[^@]+$/)) throw new Error('Email must be valid');

// inviteUser (yet another developer)
// Forgot to validate. Oops.
```

The solution is **layered responsibility**.

---

## Three Kinds of Validation

Teams get confused when they treat all "validation" as one thing.

| Kind                       | Question                             | Where                            | How                         |
| -------------------------- | ------------------------------------ | -------------------------------- | --------------------------- |
| **Boundary Parsing**       | Is this data shaped correctly?       | HTTP handlers, queue consumers   | Zod schemas                 |
| **Invariant Construction** | Can this value exist at all?         | Factory functions, branded types | `.brand<>()`, value objects |
| **Domain Rules**           | Is this operation allowed right now? | Business functions               | Database lookups, context   |

```mermaid
graph LR
    A[External Input<br/>untrusted] -->|1. Parse| B[Validated Shape<br/>correct format]
    B -->|2. Construct| C[Invariant Types<br/>always valid]
    C -->|3. Check Rules| D[Business Logic<br/>contextual]

    style A fill:#f8fafc,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style B fill:#e2e8f0,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style C fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style D fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
```

---

## 1. Boundary Parsing (Shape & Format)

**Question:** Is this untrusted data shaped correctly?

- Required fields present
- Types correct
- Format valid (email, uuid, url)
- Ranges respected
- Data normalized (trim, lowercase)

**Where:** HTTP handlers, queue consumers, CLI entrypoints, file imports.

### Parse, Don't Validate

**Validation** answers "yes/no". **Parsing** gives you a valid value or fails.

```typescript
// Validation mindset - still have a string
function isValidEmail(s: string): boolean { ... }

// Parsing mindset - get an Email type or fail
function parseEmail(s: string): Email { ... }
```

Once parsed, the value cannot be invalid by construction.

### Zod at the Entry Point

```typescript
import { z } from 'zod';

const CreateUserSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
});

type CreateUserInput = z.infer<typeof CreateUserSchema>;
```

In your HTTP handler:

```typescript
app.post('/users', async (req, res) => {
  const parsed = CreateUserSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  const user = await createUser(parsed.data, deps);
  return res.status(201).json(user);
});
```

The business function never sees invalid data. `parsed.data` is typed as `CreateUserInput`.

Reuse schemas across entry points (HTTP, CLI, queue) within a single service, but don't share them across service boundaries. Each service owns its own contract.

### Coercion & Transforms

HTTP query params are strings. Zod can coerce them:

```typescript
const PaginationSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// "?page=2&limit=50" → { page: 2, limit: 50 }
```

Clean data as you validate:

```typescript
const CreatePostSchema = z.object({
  title: z.string().transform(s => s.trim()),
  slug: z.string().transform(s => s.toLowerCase().replace(/\s+/g, '-')),
});
```

### Standardized Error Responses

```typescript
type ValidationErrorResponse = {
  error: 'VALIDATION_FAILED';
  message: string;
  issues: Array<{ path: string; message: string; code: string }>;
};

function formatZodError(error: z.ZodError): ValidationErrorResponse {
  return {
    error: 'VALIDATION_FAILED',
    message: 'Request validation failed',
    issues: error.issues.map(issue => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    })),
  };
}
```

---

## 2. Invariant Construction (Always-True Rules)

**Question:** Can this value exist at all inside the system?

- Email must be a real email
- Money must be non-negative
- IDs must be valid UUIDs
- NonEmptyArray must have at least one element

**Where:** Constructors, factory functions, branded type parsers.

You enforce these rules **once, at construction**, not on every call.

### The Problem with Plain Types

```typescript
async function sendEmail(to: string, subject: string) { ... }
```

That `string` means "any sequence of characters", and the type gives you no guarantee that it holds a valid email.

### Branded Types with Zod

```typescript
const EmailSchema = z.string().email().brand<'Email'>();
type Email = z.infer<typeof EmailSchema>;  // string & z.$brand<'Email'>

const UserIdSchema = z.string().uuid().brand<'UserId'>();
type UserId = z.infer<typeof UserIdSchema>;

const PositiveAmountSchema = z.number().positive().brand<'PositiveAmount'>();
type PositiveAmount = z.infer<typeof PositiveAmountSchema>;
```

Now you can't pass a raw string by mistake:

```typescript
function sendEmail(to: Email, subject: string) { ... }

// ❌ TypeScript error: string is not assignable to Email
sendEmail("alice@example.com", "Hello");

// ✅ Must parse first
const email = EmailSchema.parse("alice@example.com");
sendEmail(email, "Hello");
```

The burden of proof is at the boundary. Deep domain functions receive branded types and never check validity again.

### Value Objects (When You Need Behavior)

For complex invariants with behavior, use value objects:

```typescript
class Money {
  private constructor(
    readonly amount: number,
    readonly currency: string
  ) {}

  static create(
    amount: number,
    currency: string
  ): Result<Money, { type: 'INVALID_AMOUNT' } | { type: 'INVALID_CURRENCY' }> {
    if (amount < 0) return err({ type: 'INVALID_AMOUNT' });
    if (!VALID_CURRENCIES.has(currency)) return err({ type: 'INVALID_CURRENCY' });
    return ok(new Money(amount, currency));
  }

  add(other: Money): Result<Money, { type: 'CURRENCY_MISMATCH' }> {
    if (this.currency !== other.currency) return err({ type: 'CURRENCY_MISMATCH' });
    return ok(new Money(this.amount + other.amount, this.currency));
  }
}
```

The private constructor ensures you can only create `Money` through `create()`, which enforces invariants.

### Common Invariant Types

```typescript
// Email
const EmailSchema = z.string().email().brand<'Email'>();

// Positive number
const PositiveSchema = z.number().positive().brand<'Positive'>();

// Non-empty string
const NonEmptyStringSchema = z.string().min(1).brand<'NonEmptyString'>();

// UUID
const UuidSchema = z.string().uuid().brand<'Uuid'>();

// Non-empty array
const nonEmptyArray = <T extends z.ZodTypeAny>(schema: T) =>
  z.array(schema).min(1).brand<'NonEmptyArray'>();
```

> Invariants shift validation left. Once you have an `Email`, you never check if it's valid again. The type proves it was validated.

---

## 3. Domain Rules (Contextual Business Logic)

**Question:** Is this operation allowed right now?

- Insufficient balance
- Account frozen
- Email already registered
- Permission denied
- Invalid state transition

**Where:** Inside business functions. Domain validation requires context.

### When Shape Isn't Enough

An email can be well-formed but already taken. An amount can be positive but exceed the account balance. These checks need database access or business context.

```typescript
async function validateNewUser(
  args: { email: Email },  // Branded type - format already valid
  deps: { db: Database }
): Promise<Result<void, { type: 'EMAIL_EXISTS' }>> {
  const existing = await deps.db.findUserByEmail(args.email);
  if (existing) return err({ type: 'EMAIL_EXISTS' });
  return ok(undefined);
}
```

### Domain Validation in Business Functions

```typescript
type TransferError =
  | { type: 'INSUFFICIENT_FUNDS' }
  | { type: 'ACCOUNT_FROZEN' }
  | { type: 'SAME_ACCOUNT' };

async function validateTransfer(
  args: { from: AccountId; to: AccountId; amount: PositiveAmount },
  deps: { db: Database }
): Promise<Result<ValidatedTransfer, TransferError>> {
  if (args.from === args.to) {
    return err({ type: 'SAME_ACCOUNT' });
  }

  const account = await deps.db.getAccount(args.from);

  if (account.frozen) {
    return err({ type: 'ACCOUNT_FROZEN' });
  }

  if (account.balance < args.amount) {
    return err({ type: 'INSUFFICIENT_FUNDS' });
  }

  return ok({ ...args, sourceAccount: account });
}
```

### Returning Results, Not Throwing

Domain validation returns `Result` types, not exceptions. This makes failure explicit in the type signature.

```typescript
// Type tells you what can go wrong
async function validateTransfer(...): Promise<Result<ValidatedTransfer, TransferError>>

// vs throwing (caller has no idea what might fail)
async function validateTransfer(...): Promise<ValidatedTransfer>
```

See [Typed Errors](..//errors) for the full Result pattern.

---

## Internal Functions: Context Matters

Functions need different levels of defense.

### Option A: Trust Invariant Types (Default)

If you have branded types, trust them:

```typescript
async function sendWelcomeEmail(
  args: { to: Email; userName: string },
  deps: { mailer: Mailer }
): Promise<Result<void, 'SEND_FAILED'>> {
  // No validation - Email type is proof of validity
  return deps.mailer.send({
    to: args.to,
    subject: `Welcome, ${args.userName}!`,
    template: 'welcome',
  });
}
```

This is the 80% case. Types carry proof of validation.

### Option B: Shallow Assertions (Defense in Depth)

For critical paths (financial operations, security checks, safety-critical code):

```typescript
import { assert } from './utils/assert';

async function processPayment(
  args: { amount: PositiveAmount; accountId: AccountId },
  deps: PaymentDeps
): Promise<Result<Receipt, PaymentError>> {
  // Defense in depth for critical path
  assert(args.amount > 0, 'Amount must be positive');

  // ... payment logic
}
```

These assertions are:

- **Cheap.** Simple boolean checks
- **Local.** Check specific invariants, not full schema
- **Defensive.** Catch bugs during development

**When to use Option B:**

- Financial operations
- Security-critical code
- Operations that are difficult to reverse
- Debugging production issues

---

## Decision Framework

### The Defaults (80% Case)

1. Always parse at external boundaries
2. Use invariant-safe types (branded) internally
3. Enforce domain rules in business functions
4. Do not re-parse shape inside core logic

### When to Add Extra Validation

- Building public libraries or frameworks
- Crossing team or service boundaries
- Critical domains (money, auth, safety)
- Integrating with legacy or untrusted systems

### When to Trust More

- Functions are private to a module
- Types are branded and schema-generated
- Performance is critical and measured
- Correctness is already enforced by construction

### Quick Decision

| Data Source       | Approach                                        |
| ----------------- | ----------------------------------------------- |
| HTTP request      | Zod at boundary                                 |
| Queue message     | Zod at consumer                                 |
| CLI arguments     | Zod at entrypoint                               |
| Database result   | Trust if you control writes and have migrations |
| Internal function | Trust invariant types                           |
| Third-party API   | Parse and translate in its adapter              |
| Config values     | Validate at startup                             |

## Third-Party Responses Are Input Too

A provider's response crosses the same boundary as a request body, in the other direction. Its shape changes when the provider ships, not when you do, and its vocabulary (`card_error`, `decline_code`, `requires_action`) is theirs. Put one adapter between the provider and your code: an anti-corruption layer. It parses the response, translates it into your types and your errors, and is the only file that knows the provider exists.

```typescript
import { z } from 'zod';
import { ok, err, type AsyncResult } from 'awaitly';

// Only the fields we read: the provider can add fields without breaking us
const StripeCharge = z.object({
  id: z.string(),
  amount: z.number().int(),
  status: z.enum(['succeeded', 'pending', 'failed']),
});
const StripeCardError = z.object({
  error: z.object({ type: z.literal('card_error'), decline_code: z.string().optional() }),
});

// Our vocabulary. Nothing past this file knows what a Stripe charge looks like.
export type Payment = { paymentId: string; amountPence: number; settled: boolean };
export type PaymentError =
  | { type: 'PAYMENT_DECLINED'; reason: 'INSUFFICIENT_FUNDS' | 'CARD_DECLINED' }
  | { type: 'PAYMENT_UNAVAILABLE'; retryable: boolean };

export async function chargeCard(
  args: { cardToken: string; amountPence: number },
  deps: { stripe: { post(path: string, body: object): Promise<{ status: number; body: unknown }> } },
): AsyncResult<Payment, PaymentError> {
  let res: { status: number; body: unknown };
  try {
    res = await deps.stripe.post('/v1/charges', { source: args.cardToken, amount: args.amountPence, currency: 'gbp' });
  } catch {
    return err({ type: 'PAYMENT_UNAVAILABLE', retryable: true }); // network: try again
  }

  if (res.status === 200) {
    const charge = StripeCharge.safeParse(res.body);
    // A 200 we can't read is a contract change: fail loudly, don't guess
    if (!charge.success) return err({ type: 'PAYMENT_UNAVAILABLE', retryable: false });
    if (charge.data.status === 'failed') return err({ type: 'PAYMENT_DECLINED', reason: 'CARD_DECLINED' });
    return ok({ paymentId: charge.data.id, amountPence: charge.data.amount, settled: charge.data.status === 'succeeded' });
  }

  const declined = StripeCardError.safeParse(res.body);
  if (res.status === 402 && declined.success) {
    const reason = declined.data.error.decline_code === 'insufficient_funds' ? 'INSUFFICIENT_FUNDS' : 'CARD_DECLINED';
    return err({ type: 'PAYMENT_DECLINED', reason });
  }
  return err({ type: 'PAYMENT_UNAVAILABLE', retryable: res.status === 429 || res.status >= 500 });
}
```

Business code calls `chargeCard` and branches on `PAYMENT_DECLINED` or `PAYMENT_UNAVAILABLE`. When you switch providers, or the provider renames a field, one file changes.

- **Parse only what you read.** A schema of the fields you use survives the provider adding fields. Don't mirror their whole type.
- **A response you can't parse is a failure, not a guess.** Treat it like a 500 from them: a typed error the caller reports, and a log line that tells you their contract changed.
- **Translate errors where they arrive.** Provider codes become your error union in the adapter (see [mapError](../errors#2-maperror-translate-errors-at-seams) for the same move between your own layers). Decide here what is retryable, so [resilience](../resilience) wrappers don't have to know about HTTP 429.
- **Return your names.** `paymentId`, `amountPence`, `settled`: the provider's names stop at the adapter, so does its idea of what a "status" is.
- **Test at two levels.** Test the adapter against the provider's real responses with MSW or nock (see [Third-Party Doubles](../third-party-doubles)), including a decline and a response that doesn't parse. Test business code with a stub of `chargeCard`, which never needs a Stripe fixture.

---

## HTTP Status Codes

Be precise about what went wrong:

| Layer            | HTTP Status | Meaning                        | Example                                    |
| ---------------- | ----------- | ------------------------------ | ------------------------------------------ |
| Boundary parsing | 400         | Client sent bad data           | Missing field, wrong type, invalid format  |
| Domain rules     | 422         | Valid request, invalid operation | Email taken, insufficient funds          |
| Unexpected       | 500         | Server error                   | Database crash, bug                        |

```typescript
app.post('/transfers', async (req, res) => {
  // 1. Boundary parsing
  const parsed = TransferSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  // 2. Domain validation
  const validated = await validateTransfer(parsed.data, deps);
  if (!validated.ok) {
    return res.status(422).json({ error: validated.error });
  }

  // 3. Execute
  const result = await executeTransfer(validated.value, deps);
  if (!result.ok) {
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  }

  return res.status(200).json(result.value);
});
```

This separation keeps error handling honest and lets clients respond to each case. Some teams prefer 409 for unique conflicts ("email already exists"); pick one convention and keep shape errors separate from domain rule failures.

---

## Composition Pattern

Validation and execution compose when each function has a single responsibility.

```typescript
// Schema defines boundary validation
const CreateOrderSchema = z.object({
  items: z.array(OrderItemSchema).min(1),
  customerId: CustomerIdSchema,
});

type CreateOrderInput = z.infer<typeof CreateOrderSchema>;

// Domain validation - requires context
async function validateOrder(
  args: CreateOrderInput,
  deps: ValidateDeps
): Promise<Result<ValidatedOrder, { type: 'CUSTOMER_NOT_FOUND' } | { type: 'ITEM_OUT_OF_STOCK' }>> {
  const customer = await deps.db.getCustomer(args.customerId);
  if (!customer) return err({ type: 'CUSTOMER_NOT_FOUND' });

  for (const item of args.items) {
    const stock = await deps.inventory.check(item.productId);
    if (stock < item.quantity) return err({ type: 'ITEM_OUT_OF_STOCK' });
  }

  return ok({ ...args, customer });
}

// Execution - assumes valid input
async function createOrder(
  args: ValidatedOrder,
  deps: CreateDeps
): Promise<Result<Order, 'DB_ERROR'>> {
  // Business logic only - no validation
  return deps.db.insertOrder(args);
}
```

The handler composes them:

```typescript
app.post('/orders', async (req, res) => {
  const parsed = CreateOrderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(formatZodError(parsed.error));

  const validated = await validateOrder(parsed.data, deps);
  if (!validated.ok) return res.status(422).json({ error: validated.error });

  const created = await createOrder(validated.value, deps);
  if (!created.ok) return res.status(500).json({ error: 'INTERNAL_ERROR' });

  return res.status(201).json(created.value);
});
```

---

## Wrapper Pattern (Reusable Middleware)

Extract boundary validation into middleware:

```typescript
function validateBody<T>(schema: z.ZodSchema<T>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json(formatZodError(result.error));
    }
    req.body = result.data;
    next();
  };
}

// Usage
app.post('/users', validateBody(CreateUserSchema), async (req, res) => {
  // req.body is typed and validated
  const user = await createUser(req.body, deps);
  res.status(201).json(user);
});
```

Use wrappers at module or service boundaries, not everywhere.

---

## Correctness vs Performance

**Correctness wins by default.**

Validation costs microseconds. Debugging corrupted state in production costs hours.

| Operation                   | Typical Time | Relative Cost     |
| --------------------------- | ------------ | ----------------- |
| Zod parse (simple schema)   | 0.01-0.1ms   | Negligible        |
| Branded type construction   | ~0ms         | Compile-time only |
| Database query              | 1-50ms       | Dominant          |
| HTTP round trip             | 10-500ms     | Dominant          |

Optimize only when:
- Profiling shows validation is a bottleneck
- Correctness is already enforced by construction
- You're processing millions of requests per second

Until then, prefer safety.

---

## Common Failure Modes

**Validating too late.** Data enters the system unchecked, then fails deep in business logic where the error message is confusing and the stack trace is useless.

**Validating too often.** The same email format is checked in the handler, the service, and the repository. When the rules change, you update two places and miss the third.

**Schema/domain confusion.** Returning 400 for "email already taken" (a domain rule) or 422 for "email field missing" (a schema error). Clients can't tell what went wrong.

**Leaky abstractions.** Business functions accept `string` instead of `Email`, so callers don't know validation is required. The type doesn't communicate the contract.

**`unknown` past the boundary.** A function deep in the domain takes `input: unknown` and branches on `typeof input === 'string'`. That check tells you the bytes are a string. It does not tell you they are an `Email`. `unknown` belongs in two places, the argument to `safeParse` and an error's `cause`. Anywhere else, someone skipped the parsing and pushed it inward. A linter can hold this line for you; see the [Oxlint chapter](../lint#lint-for-discarded-evidence).

**Silent coercion.** Zod's `.coerce` runs `Number(input)` first, so `""`, `" "` and `null` all become `0` and pass. (`"abc"` becomes `NaN`, which `z.number()` already rejects.) Reject blank input before coercing.

```typescript
// Dangerous - "" and null become 0 silently
z.coerce.number()

// Safe - blank input fails before it is coerced
z.string().trim().min(1).pipe(z.coerce.number())
```

---

## The Rules

| Question                                   | Answer                                            |
| ------------------------------------------ | ------------------------------------------------- |
| Where do I parse shape/format?             | Boundary (Zod schema)                             |
| How do I encode "always valid" rules?      | Branded types, value objects                      |
| Where do I validate business rules?        | Business function (needs context)                 |
| Should `fn(args, deps)` validate args?     | Trust invariant types; assert for critical paths  |
| What HTTP status for bad shape?            | 400                                               |
| What HTTP status for failed business rule? | 422                                               |
| Where do provider responses become mine?   | In one adapter per provider: parse and translate  |

**The pattern:**

```typescript
// Boundary: parse and reject bad data
const parsed = Schema.safeParse(untrustedInput);
if (!parsed.success) return badRequest(parsed.error);

// Business: trust invariant types, check domain rules
const validated = await validateDomainRules(parsed.data, deps);
if (!validated.ok) return unprocessable(validated.error);

// Execute: clean logic
const result = await execute(validated.value, deps);
```

---

## What's Next

We've established where validation belongs. Parse at boundaries, construct invariants, check domain rules with context.

But look at that `validateTransfer` function:

```typescript
return err({ type: 'INSUFFICIENT_FUNDS' });
```

It returns an error instead of throwing. Why? And how do we compose these `Result` types without drowning in `if (!result.ok)` checks?

---

*Next: [Typed Errors](..//errors). Making failure explicit with Result types.*
