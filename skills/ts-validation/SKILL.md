---
name: ts-validation
description: "Use when implementing input validation with Zod schemas, branded types, and domain rules at application boundaries in TypeScript."
---

## Three-Layer Validation

Validation comes in three kinds. Keep them separate.

| Layer | Question | Where | Tool |
|---|---|---|---|
| Boundary Parsing | Is the data shaped correctly? | HTTP handlers, queue consumers, CLI | Zod schemas |
| Invariant Construction | Can this value exist at all? | Factory functions, branded types | `.brand<>()`, value objects |
| Domain Rules | Is this operation allowed now? | Business functions | DB lookups, context |

Flow: **External Input** --> parse --> **Validated Shape** --> construct --> **Invariant Types** --> check rules --> **Business Logic**

## Parse, Don't Validate

Parsing returns a typed value or fails. Validation returns a boolean and leaves you with the original type.

```typescript
// Bad: still a string after check
function isValidEmail(s: string): boolean { ... }

// Good: get Email type or fail
const EmailSchema = z.string().email().brand<'Email'>();
type Email = z.infer<typeof EmailSchema>;
const email = EmailSchema.parse(rawInput); // Email type
```

## Boundary Parsing with Zod

Parse untrusted input at entry points. Business functions never see invalid data.

```typescript
const CreateUserSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
});
type CreateUserInput = z.infer<typeof CreateUserSchema>;

app.post('/users', async (req, res) => {
  const parsed = CreateUserSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(formatZodError(parsed.error));
  const user = await createUser(parsed.data, deps);
  return res.status(201).json(user);
});
```

Use `z.coerce` for query params. `z.coerce.number()` already rejects `"abc"` (NaN) and `Infinity`, but coerces an empty string to `0`, so `?page=` passes: reject blank strings before coercing.

## Branded Types (Invariant Construction)

Encode "always valid" constraints in the type system. Validate once at construction, never again.

```typescript
const EmailSchema = z.string().email().brand<'Email'>();
const UserIdSchema = z.string().uuid().brand<'UserId'>();
const PositiveAmountSchema = z.number().positive().brand<'PositiveAmount'>();

// Deep functions accept branded types -- no re-validation needed
function sendEmail(to: Email, subject: string) { ... }
```

For complex invariants with behavior, use value objects with private constructors and a static `create()` that returns `Result`.

## Domain Rules

Business rules require context (DB, state). Return `Result` types, not exceptions.

```typescript
async function validateTransfer(
  args: { from: AccountId; to: AccountId; amount: PositiveAmount },
  deps: { db: Database }
): Promise<Result<ValidatedTransfer, { type: 'INSUFFICIENT_FUNDS' } | { type: 'ACCOUNT_FROZEN' }>> {
  const account = await deps.db.getAccount(args.from);
  if (account.frozen) return err({ type: 'ACCOUNT_FROZEN' });
  if (account.balance < args.amount) return err({ type: 'INSUFFICIENT_FUNDS' });
  return ok({ ...args, sourceAccount: account });
}
```

## HTTP Status Mapping

| Layer | Status | Meaning |
|---|---|---|
| Boundary parsing failure | **400** | Bad shape/format (missing field, wrong type) |
| Domain rule failure | **422** | Valid request, invalid operation (email taken, insufficient funds) |
| Unexpected error | **500** | Server error |

```typescript
app.post('/transfers', async (req, res) => {
  const parsed = TransferSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(formatZodError(parsed.error)); // shape

  const validated = await validateTransfer(parsed.data, deps);
  if (!validated.ok) return res.status(422).json({ error: validated.error.type }); // domain

  const result = await executeTransfer(validated.value, deps);
  if (!result.ok) return res.status(500).json({ error: 'INTERNAL_ERROR' });

  return res.status(200).json(result.value);
});
```

## Model Output Is Input

Output from a language model crosses a trust boundary like a request body, and a schema check is not enough on its own: a spec can match its schema and still render nothing. Parse its shape and its meaning against the data it will be shown with into a `CheckedCardSpec`. Send failures back to the model with a reason it can act on:

```typescript
const checkedCardSchema = (state: CardState) =>
  CardSpec.superRefine((spec, ctx) => {
    const issues = [...inventedLinks(spec), ...emptyTables(spec, state)];
    for (const message of issues) {
      ctx.addIssue({ code: 'custom', message });
    }
  }).brand<'CheckedCardSpec'>();

type CheckedCardSpec = z.infer<ReturnType<typeof checkedCardSchema>>;

function parseCardSpec(
  reply: string,
  state: CardState,
): Result<CheckedCardSpec, string[]> {
  // parseReply returns a Result, including for malformed JSON
  const json = parseReply(reply);
  if (!json.ok) return err([`The reply was not valid JSON: ${json.error.message}`]);

  const parsed = checkedCardSchema(state).safeParse(json.value);
  return parsed.success ? ok(parsed.data) : err(formatIssues(parsed.error));
}

const repair = (issues: string[]) =>
  messages.push({ role: 'user', content: `Fix these problems:\n${issues.join('\n')}` });

for (let round = 0; round < 3; round++) {
  const reply = await deps.llm.complete(messages);
  const parsed = parseCardSpec(reply, state);
  if (parsed.ok) return ok(parsed.value);
  repair(parsed.error);
}
return err({ type: 'INVALID_MODEL_OUTPUT' });
```

- **Carry the proof:** downstream rendering accepts `CheckedCardSpec`. The parser applies the brand only after schema and semantic checks pass, without a type assertion. It proves checks against the supplied data snapshot; parse again if that data changes.
- **Check against real data:** every binding resolves; a table bound to an empty result is flagged when another result has rows; every link comes from the data, not from the model.
- **Write issues for the model:** name the field and the fix ("bind rows to one of /byCorridor"), not a stack trace.
- **Bound the loop:** a fixed number of rounds, then a typed failure the caller reports. Never ship the last invalid attempt.
- **Test with scripted replies:** a fake model that returns a bad reply, then a good one, and records what it was told. Assert the repair message and the final output.
- **Check your checks:** test each rule against the real renderer's output. A rule written against the wrong shape (one block type of two) passes every time.

## Third-Party Responses Are Input Too

A provider's response is untrusted input in the other direction, in the provider's vocabulary. Put one adapter (an anti-corruption layer) per provider: it parses the response, translates it into your types and errors, and is the only file that knows the provider exists.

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

- **Parse only the fields you read**, so the provider adding fields breaks nothing.
- **An unparseable response is a typed failure**, never a guess: their contract changed.
- **Translate errors in the adapter**, and decide there what is retryable.
- **Return your names**; provider names stop at the adapter.
- **Test the adapter** against real provider responses with MSW/nock (see ts-testing-external), including a decline and an unparseable body. **Test business code** with a stub of the adapter.

## Quick Rules

- Parse shape/format at boundary with Zod. Return 400 on failure.
- Encode "always valid" with branded types or value objects. Never re-check downstream.
- Validate business rules in business functions with context. Return 422 on failure.
- Internal `fn(args, deps)` trusts invariant types. Add assertions only for critical paths (money, auth, safety).
- Reuse schemas within a service but not across service boundaries.
- Correctness wins over performance by default: Zod parsing is ~0.01-0.1ms, negligible vs DB/HTTP.
- Wrap each third-party provider in one adapter that parses its responses and translates them and its errors into your types.
- Treat model output as untrusted input: schema-check it, check it against the data it will be shown with, and repair or fail within a bounded loop.
