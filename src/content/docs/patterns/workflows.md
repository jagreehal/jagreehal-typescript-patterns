---
title: Composing Workflows
description: Orchestrate multi-step operations with sagas, parallel execution, batch processing, and human-in-the-loop patterns using awaitly.
---

*Previously: [Typed Errors](..//errors). We learned to make failure explicit. But what happens when a multi-step operation fails halfway through?*

---

You've shipped checkout to production. A customer buys an item. Payment succeeds. Then your inventory service times out. The customer was charged but never got their order. Your database shows the payment, but no order record. Your support team spends 45 minutes reconciling the mess by hand.

Individual functions with Result types handle single failures well. Real operations span multiple services, databases, and external APIs. When one step fails in the middle, you have a consistency problem that error handling alone can't solve.

---

## The Sequential Trap

Developers chain async calls in a straight line, handling errors at the end:

```typescript
async function checkout(
  args: { userId: string; cartItems: CartItem[]; paymentMethod: string },
  deps: CheckoutDeps
): Promise<Result<Order, CheckoutError>> {
  try {
    // Step 1: Charge the customer
    const payment = await deps.payments.charge(args.paymentMethod, calculateTotal(args.cartItems));

    // Step 2: Reserve inventory
    const reservation = await deps.inventory.reserve(args.cartItems);

    // Step 3: Create the order
    const order = await deps.orders.create({
      userId: args.userId,
      items: args.cartItems,
      paymentId: payment.id,
      reservationId: reservation.id,
    });

    return ok(order);
  } catch (error) {
    return err({ type: 'CHECKOUT_FAILED', cause: error });
  }
}
```

Suppose step 2 fails after step 1 succeeds.

The customer is charged, but there's no order. The reservation never ran. You have money and no record of what it's for. The `catch` block doesn't help, since it doesn't know which step succeeded before the failure.

```mermaid
graph LR
    A[Charge Payment] -->|Success| B[Reserve Inventory]
    B -->|TIMEOUT| C[??? Customer charged, no order]

    style A fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style B fill:#f87171,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style C fill:#fbbf24,stroke:#0f172a,stroke-width:2px,color:#0f172a
```

This code reports *individual* failures but stays silent about *partial* ones, such as step 2 of 5 failing.

The code doesn't record which side effects already happened. Without that, you can't compensate, retry, or resume from a checkpoint.

---

## Your First Workflow

`createWorkflow` gives you a structured way to compose Result-returning functions:

```typescript
import { ok, err, createWorkflow, type AsyncResult } from 'awaitly';

// Define operations that return Results
async function chargePayment(
  args: { amount: number; method: string },
  deps: { payments: PaymentService }
): AsyncResult<Payment, { type: 'PAYMENT_DECLINED' } | { type: 'PAYMENT_ERROR' }> {
  const result = await deps.payments.charge(args.amount, args.method);
  if (result.declined) return err({ type: 'PAYMENT_DECLINED' });
  if (result.error) return err({ type: 'PAYMENT_ERROR' });
  return ok({ id: result.id, amount: args.amount });
}

async function reserveInventory(
  args: { items: CartItem[] },
  deps: { inventory: InventoryService }
): AsyncResult<Reservation, { type: 'OUT_OF_STOCK' }> {
  const available = await deps.inventory.checkAll(args.items);
  if (!available) return err({ type: 'OUT_OF_STOCK' });
  return ok(await deps.inventory.reserve(args.items));
}

async function createOrder(
  args: { userId: string; payment: Payment; reservation: Reservation },
  deps: { orders: OrderService }
): AsyncResult<Order, { type: 'ORDER_CREATION_FAILED' }> {
  try {
    const order = await deps.orders.create(args);
    return ok(order);
  } catch {
    return err({ type: 'ORDER_CREATION_FAILED' });
  }
}
```

Now compose them with a workflow:

```typescript
// Pass operations to createWorkflow - they're used for error type inference
// and handed back to the callback as bound `steps`
const checkout = createWorkflow('checkout', { chargePayment, reserveInventory, createOrder });

const result = await checkout.run(async ({ steps }) => {
  // steps mirrors { chargePayment, reserveInventory, createOrder }
  const payment = await steps.chargePayment({ amount: 99, method: 'card_xxx' });
  const reservation = await steps.reserveInventory({ items: cartItems });
  const order = await steps.createOrder({ userId, payment, reservation });

  return order;
});
```

Each `steps.*` call is a step named after the dep. When you need per-step options (retries, timeouts, compensation, an explicit cache key), use the explicit form, `step('id', () => deps.fn(args), opts)`, which is also on the callback: `async ({ steps, step, deps }) => ...`. Either way, a step:

- Unwraps `ok` results and gives you the value
- Short-circuits on `err` and returns without running the rest
- Collects all possible error types for you

```typescript
// result.error is automatically typed as:
// { type: 'PAYMENT_DECLINED' } | { type: 'PAYMENT_ERROR' } | { type: 'OUT_OF_STOCK' }
//   | { type: 'ORDER_CREATION_FAILED' } | UnexpectedError
```

`UnexpectedError` captures failures that weren't returned as `err()` by your operations. This is usually a thrown exception (including those from libraries) or anything else that escapes your typed error model (unexpected states). The original error is on `result.error.cause`.

If you want timeouts or network failures to be typed, catch them inside the operation and return a domain error (e.g., `err({ type: 'PAYMENT_TIMEOUT' })`):

```typescript
import { isUnexpectedError } from 'awaitly';

if (!result.ok && isUnexpectedError(result.error)) {
  console.log('Original error:', result.error.cause);  // The thrown exception
}
```

You write no manual `if (!result.ok)` checks, and the type system documents what can go wrong.

We've eliminated boilerplate and made error types explicit across steps. But we still haven't solved the partial failure problem. If payment succeeds and inventory fails, the customer is still charged. Step through it:

<auto-visualizer id="checkout-workflow" caption="checkout, drawn by awaitly-analyze from the workflow above: each step, the errors it can return, and where they end" colors='{"done":"green","failed":"red"}' walkthrough='[{"event":{"type":"xstate.done.actor","actorId":"chargePayment"},"note":"chargePayment succeeds: the customer has been charged."},{"event":{"type":"xstate.error.actor","actorId":"reserveInventory","error":"OUT_OF_STOCK"},"note":"reserveInventory fails with OUT_OF_STOCK. The workflow stops, createOrder never runs, and nothing gives the money back."}]'>
  <script type="application/json">{"id":"checkout","initial":"chargePayment","states":{"chargePayment":{"id":"chargePayment","meta":{"callee":"chargePayment","errors":["PAYMENT_DECLINED","PAYMENT_ERROR"],"location":{"filePath":"checkout.ts","line":21,"column":26}},"invoke":{"id":"chargePayment","src":"chargePayment","onDone":{"target":"#reserveInventory"},"onError":{"target":"#failed"}}},"reserveInventory":{"id":"reserveInventory","meta":{"callee":"reserveInventory","errors":["OUT_OF_STOCK"],"location":{"filePath":"checkout.ts","line":22,"column":30}},"invoke":{"id":"reserveInventory","src":"reserveInventory","onDone":{"target":"#createOrder"},"onError":{"target":"#failed"}}},"createOrder":{"id":"createOrder","meta":{"callee":"createOrder","errors":["ORDER_CREATION_FAILED"],"location":{"filePath":"checkout.ts","line":23,"column":24}},"invoke":{"id":"createOrder","src":"createOrder","onDone":{"target":"#done"},"onError":{"target":"#failed"}}},"done":{"id":"done","type":"final"},"failed":{"id":"failed","type":"final","description":"Fails with: PAYMENT_DECLINED | PAYMENT_ERROR | OUT_OF_STOCK | ORDER_CREATION_FAILED","meta":{"errors":["PAYMENT_DECLINED","PAYMENT_ERROR","OUT_OF_STOCK","ORDER_CREATION_FAILED"]}}}}</script>
</auto-visualizer>

The chart is not drawn by hand. [awaitly-analyze](https://www.npmjs.com/package/awaitly-analyze) read the workflow's source and wrote it as an XState machine: one state per step, each step's error types, and the `failed` state that collects them. [Keep the Diagram in the Build](#keep-the-diagram-in-the-build) shows how to keep that true as the code changes.

---

## When Failure Means Rollback: The Saga Pattern

Your on-call phone rings. A customer placed an order, got charged twice, and the order never shipped. You check the logs: the first payment succeeded, inventory check failed, retry charged again, and the order creation threw an exception. There's no compensation logic. You spend 2 hours refunding and reconciling by hand.

A saga fixes this: each step declares both what to do and what to undo. If any step fails, the saga compensates previous steps in reverse order.

```typescript
import { createSagaWorkflow, isSagaCompensationError } from 'awaitly/durable';

// Name the saga, then pass all operations (actions + compensations)
const sagaCheckout = createSagaWorkflow('checkout', {
  chargePayment,
  refundPayment,
  reserveInventory,
  releaseInventory,
  createOrder,
  cancelOrder,
});

const result = await sagaCheckout.run(async ({ step, deps }) => {
  // Step 1: Charge with compensation
  const payment = await step(
    'charge-payment',
    () => deps.chargePayment({ amount: 99, method: 'card_xxx' }),
    { compensate: (payment) => deps.refundPayment({ paymentId: payment.id }) }
  );

  // Step 2: Reserve inventory with compensation
  const reservation = await step(
    'reserve-inventory',
    () => deps.reserveInventory({ items: cartItems }),
    { compensate: (reservation) => deps.releaseInventory({ reservationId: reservation.id }) }
  );

  // Step 3: Create order with compensation
  const order = await step(
    'create-order',
    () => deps.createOrder({ userId, payment, reservation }),
    { compensate: (order) => deps.cancelOrder({ orderId: order.id }) }
  );

  return order;
});
```

`compensate` is a step option on every awaitly workflow. `createSagaWorkflow` is `createWorkflow` with `SagaCompensationError` added to the error union, so the compiler reminds you to handle failed rollbacks.

If `createOrder` fails after payment and inventory succeed:

```text
Step 1: charge-payment ✓
Step 2: reserve-inventory ✓
Step 3: create-order ✗

Compensation order (LIFO):
1. releaseInventory(reservation.id)
2. refundPayment(payment.id)
```

The customer gets refunded and inventory is released, with no orphaned charges.

```mermaid
graph TD
    subgraph Happy["Happy Path"]
        H1[Charge Payment] --> H2[Reserve Inventory]
        H2 --> H3[Create Order]
        H3 --> H4[Success]
    end

    subgraph Rollback["Failure Path"]
        F1[Charge Payment ✓] --> F2[Reserve Inventory ✓]
        F2 --> F3[Create Order ✗]
        F3 --> F4[Release Inventory]
        F4 --> F5[Refund Payment]
        F5 --> F6[Error Returned]
    end

    style H1 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style H2 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style H3 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style H4 fill:#86efac,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F1 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F2 fill:#cbd5e1,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F3 fill:#f87171,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F4 fill:#fbbf24,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F5 fill:#fbbf24,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style F6 fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
```

### Handling Compensation Errors

If every compensation succeeds, `result.error` is the original error that triggered the rollback. If compensation itself fails, you get a `SagaCompensationError`:

```typescript
if (!result.ok && isSagaCompensationError(result.error)) {
  console.log('Saga failed, compensations may have partially succeeded');
  console.log('Triggered by:', result.error.originalError);
  console.log('Compensation errors:', result.error.compensationErrors); // [{ stepName, error }]
  // Alert ops team for manual intervention
  await alertOps('Saga compensation had errors', result.error);
}
```

In awaitly, if a compensation fails, the saga still attempts remaining compensations (it doesn't stop early) and returns a structured error describing what succeeded and what didn't. This gives you the best chance of cleanup while providing enough information for manual intervention when needed.

### Compensation Limitations

Compensations are **best-effort, not transactional**. Some actions cannot be undone:

- **Sent emails** – You can't unsend an email. At best, send a correction.
- **Published events** – Downstream consumers may have already acted on them.
- **Time-sensitive reservations** – A hotel room for tonight can't be "unreserved" if the guest already checked in.
- **External API calls** – The third-party may not support reversal.

**Compensation Checklist:**

| Property | Why it matters |
|----------|----------------|
| **Safe** | Compensation must not cause additional harm (e.g., double-refunding) |
| **Idempotent** | Running twice produces the same result (compensation itself may fail and retry) |
| **Observable** | Log and emit metrics so you know when compensations run and whether they succeed |
| **Alerting** | Failed compensations need human attention; don't swallow errors |
| **Bounded** | Consider timeouts; a hanging compensation blocks the saga's error path |
| **Eventual** | Compensation success ≠ immediate effect (refunds may be "pending" for days) |

```typescript
// Good: Observable, idempotent compensation with timeout
{
  compensate: async (payment) => {
    const span = tracer.startSpan('refund-payment');
    try {
      // Idempotent: refund API checks if already refunded
      const result = await deps.refundPayment({
        paymentId: payment.id,
        idempotencyKey: `refund-${payment.id}`,
        signal: AbortSignal.timeout(30_000), // Bounded: don't hang the error path
      });
      span.setStatus({ code: result.ok ? 'OK' : 'ERROR' });
      return result;
    } finally {
      span.end();
    }
  },
}
```

When compensation is impossible, document what *can* be done (e.g., "queue for manual review") rather than leaving a no-op.

### Idempotency and Retries

When combining sagas with retries (via `step.retry()` from [Resilience Patterns](..//resilience)), ensure side-effecting steps are idempotent. Use idempotency keys so a retry can't double-apply:

```typescript
const payment = await step(
  'charge-payment',
  () => deps.chargePayment({ amount, method, idempotencyKey: `order-${orderId}` }),
  { compensate: (p) => deps.refundPayment({ paymentId: p.id }) }
);
```

Without an idempotency key, a retry after a timeout could charge the customer twice.

### Delivery Semantics: At-Least-Once Reality

Idempotency keys help, but understand what they *don't* guarantee:

**The timeout problem:**
```
Client → Payment API → [timeout] → Client retries
                    ↓
              Payment succeeded (unknown to client)
```

Your request succeeded, but the response was lost. With an idempotency key, the retry returns the original result instead of charging twice. That works only if **the provider supports idempotency keys** and you reuse the same key.

**What this means:**

| Scenario | Without idempotency key | With idempotency key |
|----------|------------------------|---------------------|
| Request fails before processing | Safe to retry | Safe to retry |
| Request succeeds, response lost | **Double charge** | Returns original result |
| Request processed, then retry with *different* key | **Double charge** | **Double charge** |

**You get at-least-once, not exactly-once.** The saga may execute a step multiple times during retries. Design for this:

```typescript
// Bad: Non-idempotent - creates duplicate records on retry
await step(
  'create-order',
  () => deps.createOrder({ userId, items }),
  { compensate: (o) => deps.cancelOrder({ orderId: o.id }) }
);

// Good: Idempotent - uses external reference as natural key
await step(
  'create-order',
  () => deps.createOrder({ userId, items, orderReference: `cart-${cartId}` }),
  { compensate: (o) => deps.cancelOrder({ orderId: o.id }) }
);
```

**Where duplicates can still occur:**
1. **No idempotency support** – Some APIs don't support idempotency keys
2. **Key mismatch** – Using a different key on retry (e.g., regenerating a UUID)
3. **Key expiration** – Many providers expire idempotency keys after 24-48 hours
4. **Cross-system** – Your DB write is idempotent, but the downstream webhook isn't

When exact-once matters (financial transactions, inventory), combine idempotency keys with reconciliation jobs that detect and resolve duplicates.

### Saga + Retry Interaction

Combining compensated steps with retry logic (e.g., the `retry` step option from resilience patterns) introduces additional hazards:

**The crash window problem:**
```
step('charge-payment') → payment succeeds → [CRASH before step recorded]
                                                    ↓
                              Saga resumes → retries chargePayment → double charge
```

Even with idempotency keys, your system only "knows" a step completed if you recorded it (via persisted workflow state, a database write, or the external system's idempotency guarantees). If your process crashes after the side effect but before the saga records completion, a retry will re-execute the action.

**Key constraints for safe saga retries:**

1. **Actions must be idempotent** – The action itself (not just the API call) must handle re-execution safely
2. **Compensation history isn't replayed** – Retrying a saga step re-runs the action, but if the saga later fails, compensation runs once (not once per retry)
3. **Persist state after side-effecting steps** – If your workflow supports persisted state, save it as soon as a side-effecting step succeeds (this is your responsibility, not automatic)

```typescript
// Dangerous: hand-rolled retry loop around the step (multiple step events, confusing observability)
const payment = await myRetryHelper(
  () => step('charge-payment', () => deps.charge({ amount, idempotencyKey })),
  { attempts: 3 }
);

// Better: retry as a step option (one logical step, one set of events, one compensation)
const payment = await step(
  'charge-payment',
  () => deps.charge({ amount, idempotencyKey }),
  {
    retry: { attempts: 3 },
    compensate: (p) => deps.refund({ paymentId: p.id }),
  }
);
```

When in doubt, make your actions idempotent at the domain level (check-then-act with database constraints) rather than relying on idempotency keys alone.

### Not Everything Needs Compensation

Read operations and idempotent operations don't need compensation:

```typescript
const orderSaga = createSagaWorkflow('order', {
  fetchUser,
  chargePayment,
  refundPayment,
  recordEmailSent,  // Idempotent via upsert
});

const result = await orderSaga.run(async ({ steps, step, deps }) => {
  // No compensation needed for reads
  const user = await steps.fetchUser({ userId });

  // Needs compensation - creates state
  const payment = await step(
    'charge-payment',
    () => deps.chargePayment({ amount, method }),
    { compensate: (p) => deps.refundPayment({ paymentId: p.id }) }
  );

  // Idempotent via upsert (uses orderId as key) - no compensation needed
  await steps.recordEmailSent({ email: user.email, orderId });

  return { payment };
});
```

### Concurrency Hazards in Sagas

Inventory reservation is a classic race condition. Two concurrent checkouts for the last item:

```
Saga A: reserve(item) → success (1 left → 0 left)
Saga B: reserve(item) → success (0 left → -1 left) ← oversold!
```

**The compensation race is worse:**

```
Saga A: reserve → charge → [charge fails] → release
Saga B:              reserve (while A is releasing) → charge → ship
                              ↑
                     B reserved the item A is about to release
```

**Mitigation strategies:**

1. **Use leases with TTLs, not permanent reservations:**

```typescript
const reservation = await step(
  'reserve-inventory',
  () => deps.reserveInventory({
    items,
    leaseDurationMs: 5 * 60 * 1000,  // 5-minute hold
    leaseId: `checkout-${checkoutId}`
  }),
  { compensate: (r) => deps.releaseInventory({ leaseId: r.leaseId }) }
);
```

If the saga crashes without compensating, the lease expires on its own, leaving no orphaned reservations.

2. **Make release idempotent and lease-aware:**

```typescript
async function releaseInventory({ leaseId }: { leaseId: string }): AsyncResult<void, { type: 'ALREADY_RELEASED' }> {
  const lease = await db.leases.find(leaseId);
  if (!lease || lease.expired || lease.released) {
    // Already released or expired - idempotent success
    return ok(undefined);
  }
  await db.leases.update(leaseId, { released: true });
  await db.inventory.increment(lease.itemId, lease.quantity);
  return ok(undefined);
}
```

3. **Consider compensation timing:**

```typescript
// Compensation should check if the reservation is still valid
compensate: async (reservation) => {
  const current = await deps.getReservation({ id: reservation.id });
  if (current.status === 'converted_to_order') {
    // Another saga completed the order - don't release!
    return ok(undefined);
  }
  return deps.releaseInventory({ reservationId: reservation.id });
}
```

Compensations must handle the case where time has passed and state has changed, so check current state before compensating.

**Avoid check-then-reserve patterns.** The overselling example above happens when `checkAvailability` and `reserve` are separate calls. Prefer a single atomic `reserveIfAvailable` endpoint that uses database constraints:

```typescript
// Fragile: TOCTOU race between check and reserve
const available = await deps.inventory.checkAvailable(itemId, quantity);
if (!available) return err({ type: 'OUT_OF_STOCK' });
await deps.inventory.reserve(itemId, quantity);  // Another request may have reserved it

// Better: Atomic reserve with constraint
const result = await deps.inventory.reserveIfAvailable(itemId, quantity);
// Uses: UPDATE inventory SET reserved = reserved + ? WHERE id = ? AND (available - reserved) >= ?
```

---

## Multi-API Orchestration: Parallel Operations

Your dashboard loads user profile, recent orders, and recommendations. Sequential calls take 900ms (300ms each). They're independent, so run them in parallel.

```typescript
import { allAsync, createWorkflow } from 'awaitly';

const loadDashboard = createWorkflow('loadDashboard', { fetchProfile, fetchOrders, fetchRecommendations });

const result = await loadDashboard.run(async ({ step, deps }) => {
  // Run all three in parallel - fail fast if any fails
  const [profile, orders, recs] = await step('loadDashboard', () =>
    allAsync([
      deps.fetchProfile({ userId }),
      deps.fetchOrders({ userId, limit: 5 }),
      deps.fetchRecommendations({ userId }),
    ])
  );

  return { profile, orders, recommendations: recs };
});
```

`allAsync` is like `Promise.all` but for Results: it waits for every operation, then returns the values if all succeeded, or the first `err` in array order. It does not return early on the first failure to arrive.

**Cancellation caveat:** "Fail-fast" means the workflow returns early, but in-flight requests may continue running (standard JavaScript Promise behavior). For side-effecting calls or rate-limited APIs, pass an `AbortSignal` to cancel abandoned work:

```typescript
const controller = new AbortController();

const result = await step('loadDashboard', async () => {
  const promise = allAsync([
    deps.fetchProfile({ userId, signal: controller.signal }),
    deps.fetchOrders({ userId, limit: 5, signal: controller.signal }),
    deps.fetchRecommendations({ userId, signal: controller.signal }),
  ]);

  // Abort when the group fails (if allAsync fails fast, this stops stragglers)
  // allAsync resolves to an err Result (it does not reject), so check the Result
  const group = await promise;
  if (!group.ok) controller.abort();

  return group;
});
```

Note: Cancellation requires support at the fetch layer (e.g., `fetch` with `signal`, or your HTTP client's abort mechanism). Without it, requests complete even after abort is called. If `allAsync` doesn't fail fast, you'll need a helper that aborts when the first failure is observed.

### Collecting All Errors with step.allSettled

When you need to know all failures (not just the first), use `step.allSettled`. Each operation runs as its own step, and the run carries on with what succeeded:

```typescript
const result = await loadDashboard.run(async ({ step, deps }) => {
  const { values, errors } = await step.allSettled('dashboard', {
    profile: () => deps.fetchProfile({ userId }),
    orders: () => deps.fetchOrders({ userId, limit: 5 }),
    recommendations: () => deps.fetchRecommendations({ userId }),
  });

  // values holds what succeeded, by key; errors holds every failure, in declaration order
  if (errors.length > 0) console.log('Failures:', errors.map((e) => e.type));
  return values;
});
```

A failed operation doesn't end the run: its error goes into `errors` and stays out of the run's own error union. An operation that throws still ends the run. Use it to report every failure at once, or to carry on with partial results. Don't reach for `Promise.allSettled()` inside a workflow: its calls run outside the steps, so they get no caching, resume or spans. Outside a workflow, `allSettledAsync` from `awaitly` collects the errors into a single Result.

### Racing to First Success

For failover between primary and backup endpoints:

```typescript
import { anyAsync } from 'awaitly';

// Use first endpoint that responds successfully
const result = await anyAsync([
  fetchFromPrimary(id),
  fetchFromBackup(id),
  fetchFromCache(id),
]);

if (result.ok) {
  // Got data from whichever responded first
  return result.value;
}
```

`anyAsync` returns the first successful result. Use it for failover patterns or racing equivalent endpoints.

### Parallel with Dependencies

Some operations depend on others:

```typescript
const userDashboard = createWorkflow('userDashboard', { fetchUser, fetchPosts, fetchFriends, fetchSettings });

const result = await userDashboard.run(async ({ steps, step, deps }) => {
  // Fetch user first
  const user = await steps.fetchUser({ userId });

  // Then fetch user's data in parallel
  const [posts, friends, settings] = await step('loadUserData', () =>
    allAsync([
      deps.fetchPosts({ userId: user.id }),
      deps.fetchFriends({ userId: user.id }),
      deps.fetchSettings({ userId: user.id }),
    ])
  );

  return { user, posts, friends, settings };
});
```

Run a step sequentially when it needs another step's output, and in parallel otherwise.

---

## Batch Processing at Scale

Your migration script processes 50,000 user records. At record 47,000, your machine crashes. You restart, and it starts from record 1: another 47,000 API calls. Your rate limit budget for the day is gone.

```typescript
import { ok, err, processInBatches } from 'awaitly';

const result = await processInBatches(
  users,  // Array of 50,000 users
  async (user, index) => {
    // Callback returns AsyncResult, consistent with the rest of awaitly
    const migrated = await migrateUser(user, deps);
    if (!migrated) return err({ type: 'MIGRATION_FAILED' });
    return ok(migrated);
  },
  {
    batchSize: 100,        // 100 users per batch
    concurrency: 10,       // 10 concurrent operations
    batchDelayMs: 50,      // 50ms between batches (rate limiting)
  },
  {
    onProgress: (progress) => {
      console.log(`${progress.percent}% complete (${progress.processed}/${progress.total})`);
    },
    afterBatch: async () => {
      // Checkpoint after each batch for resumability
      await db.checkpoint();
      return ok(undefined);
    },
  }
);
```

### Presets for Common Scenarios

```typescript
import { processInBatches, batchPresets } from 'awaitly';

// Conservative: batchSize=20, concurrency=3, delay=50ms
// Good for memory-constrained environments or strict rate limits
await processInBatches(items, process, batchPresets.conservative);

// Balanced: batchSize=50, concurrency=5, delay=10ms
// Good for typical workloads
await processInBatches(items, process, batchPresets.balanced);

// Aggressive: batchSize=100, concurrency=10, no delay
// Good when memory isn't a concern and API allows high throughput
await processInBatches(items, process, batchPresets.aggressive);
```

### Error Handling

Processing stops on the first error, with context about where it failed:

```typescript
import { isBatchProcessingError } from 'awaitly';

if (!result.ok) {
  if (isBatchProcessingError(result.error)) {
    console.log('Failed at item:', result.error.itemIndex);
    console.log('In batch:', result.error.batchNumber);
    console.log('Underlying error:', result.error.error);
    // Resume from result.error.itemIndex on next run
  }
}
```

**Safe resumption patterns:**

Using `itemIndex` for resumption only works if your input array is stable between runs. In production, prefer cursor-based approaches:

```typescript
// Fragile: Array index changes if items are added/removed
await processInBatches(users.slice(lastFailedIndex), processUser, options);

// Better: Checkpoint the last processed ID
const checkpoint = await db.checkpoints.get('user-migration');
const unprocessed = await db.users.findMany({
  where: { id: { gt: checkpoint?.lastProcessedId ?? '' } },
  orderBy: { id: 'asc' },
});

await processInBatches(unprocessed, async (user) => {
  const result = await migrateUser(user);
  if (result.ok) {
    await db.checkpoints.upsert('user-migration', { lastProcessedId: user.id });
  }
  return result;
}, { ...options, concurrency: 1 }); // a single cursor is only safe when items finish in order
```

For jobs where order may change (e.g., priority queues), checkpoint a *set* of processed IDs rather than a single cursor. **Caution:** tracking a set can grow unbounded; prefer cursor checkpoints with stable ordering, idempotent writes, or a "processed" marker column in your data store.

The most robust pattern is idempotent processing + a "processed" marker or unique constraint, so reprocessing after a crash is safe.

---

## Human-in-the-Loop: Approval Workflows

Refunds over $1000 require manager approval. The customer clicks 'refund', and then nothing happens on its own. The request sits in a database table. Someone checks the table by hand and sometimes forgets. Other times the refund is approved but the code to process it isn't connected to the approval system.

With awaitly, approval is a first-class step:

```typescript
import {
  createWorkflow,
  createApprovalStep,
  createResumeStateCollector,
} from 'awaitly';

// Define the approval step (parameterized by refundId at runtime)
const createRefundApprovalStep = (refundId: string) =>
  createApprovalStep({
    key: `refund-approval:${refundId}`,
    checkApproval: async () => {
      const record = await db.approvals.find(refundId);
      if (!record) return { status: 'pending' };
      return record.approved
        ? { status: 'approved', value: record }
        : { status: 'rejected', reason: record.reason };
    },
  });

async function processRefundRequest(refundId: string, orderId: string) {
  const collector = createResumeStateCollector();
  const approvalStep = createRefundApprovalStep(refundId);

  // Workflow with approval; the collector records every completed step.
  // approvalStep is a dep so its PendingApproval | ApprovalRejected errors join the union.
  const refundWorkflow = createWorkflow(
    'refund',
    { calculateRefund, processRefund, approvalStep },
    { onEvent: collector.handleEvent }
  );

  const result = await refundWorkflow.run(async ({ steps, step }) => {
    const refund = await steps.calculateRefund({ orderId });

    // Workflow pauses here until approved; a rejection short-circuits with ApprovalRejected.
    // The key is what injectApproval targets later.
    if (refund.amount > 1000) {
      await step('refundApproval', approvalStep, {
        key: `refund-approval:${refundId}`,
      });
    }

    return await steps.processRefund({ refund });
  });

  return { result, collector };
}
```

### Check for Pending Approval

```typescript
import { isPendingApproval, serializeResumeState } from 'awaitly';

const { result, collector } = await processRefundRequest(refundId, orderId);

if (!result.ok && isPendingApproval(result.error)) {
  // Save workflow state for later
  await db.pendingWorkflows.create({
    id: refundId,
    state: JSON.stringify(serializeResumeState(collector.getResumeState())),
  });

  // Notify the approver
  await sendSlackMessage(`Refund ${refundId} needs manager approval`);
}
```

### Resume After Approval

When the manager approves:

```typescript
import { createWorkflow, injectApproval, deserializeResumeState } from 'awaitly';

// Load saved state
const saved = await db.pendingWorkflows.find(refundId);
const state = deserializeResumeState(JSON.parse(saved.state));

// Inject the approval
const updatedState = injectApproval(state, {
  stepKey: `refund-approval:${refundId}`,
  value: { approvedBy: 'manager@company.com', timestamp: Date.now() },
});

// Resume: run the same workflow body with the updated state
const workflow = createWorkflow('refund', { calculateRefund, processRefund, approvalStep });
const result = await workflow.run(async ({ steps, step }) => {
  const refund = await steps.calculateRefund({ orderId });                // Replayed from state
  const approval = await step('refundApproval', approvalStep, {
    key: `refund-approval:${refundId}`,                                    // Returns injected approval
  });
  return await steps.processRefund({ refund, approval });                 // Actually executes now
}, { resumeState: updatedState });
```

**Security considerations:** `injectApproval` lets code bypass the normal approval check, so in production:

1. **Verify approver identity** – Ensure the approver is authorized for this approval type
2. **Audit log all approvals** – Record who approved, when, and what workflow it affected
3. **Validate approval context** – Check that the approval matches the pending workflow (e.g., refund amount hasn't changed)

```typescript
// Before injecting approval, validate the approver
const approver = await auth.getCurrentUser();
if (!approver.permissions.includes('approve:refunds')) {
  throw new Error('Unauthorized approver');
}

await auditLog.record({
  action: 'workflow_approval',
  workflowId: refundId,
  approvedBy: approver.id,
  approvalKey: `refund-approval:${refundId}`,
  timestamp: Date.now(),
});

const updatedState = injectApproval(state, { /* ... */ });
```

**Source of truth:** Treat your approvals table as the system of record. `injectApproval` only mutates workflow state for resumption. When an approver acts: write the decision to your database first, then inject and resume using that recorded decision. If your system crashes between inject and resume, the DB record makes a safe retry possible.

### Testing Approval Workflows

Don't wait for humans in tests. Inject approvals using `injectApproval()` with `resumeState`:

```typescript
import { createWorkflow, injectApproval } from 'awaitly';

const approvalStep = createRefundApprovalStep('test-refund-123');

// Create resume state with pre-approved value
const emptyState = { steps: new Map() };
const resumeState = injectApproval(emptyState, {
  stepKey: 'refund-approval:test-refund-123',
  value: { approved: true, approvedBy: 'test@test.com' },
});

// Workflow uses cached approval from resumeState
const workflow = createWorkflow('refund', { calculateRefund, processRefund, approvalStep });

const result = await workflow.run(async ({ steps, step }) => {
  const refund = await steps.calculateRefund({ orderId });
  // Must use matching key for cache lookup
  const approval = await step('refundApproval', approvalStep, {
    key: 'refund-approval:test-refund-123',
  });
  return await steps.processRefund({ refund, approval });
}, { resumeState });
```

### Durability Boundaries

The `serializeResumeState` / `deserializeResumeState` / `injectApproval` pattern saves **workflow execution state**, not your application's side effects. Understand what's persisted:

**What IS persisted (via `collector.getResumeState()`):**
- Which steps have completed
- Return values from completed steps (for replay)
- Which approval steps are pending/approved
- Step keys (the step ID, or the explicit `key` option)

**What IS NOT persisted:**
- External side effects (payments charged, emails sent, inventory reserved)
- Database transactions
- In-flight HTTP requests
- Local variables outside of step returns

**This is not transactional replay.** When you resume a workflow:

```typescript
const body = async ({ steps, step }) => {
  const a = await steps.fetchA();                     // 1
  const b = await steps.chargeCard();                 // 2
  const c = await step('approval', approvalStep);     // 3
  return await steps.ship();                          // 4
};

// Original run (workflow created with onEvent: collector.handleEvent):
// steps 1-2 complete and are cached - PAYMENT ALREADY HAPPENED
// step 3 is pending - workflow paused here
const result = await workflow.run(body);

// After approval, resumed with state:
// steps 1-2 replay from state (no API call), step 3 returns the injected approval,
// step 4 actually executes now
const resumed = await workflow.run(body, { resumeState: updatedState });
```

**Key implications:**

1. **Steps are replayed, not re-executed** – On resume, completed steps return their cached values without calling the function again.

2. **Crashes between step completion and state persistence lose data** – If your process dies after `chargeCard()` completes but before you persist `collector.getResumeState()`, you'll retry the payment on resume (unless you use idempotency keys).

3. **External state may have changed** – The inventory you reserved 2 hours ago (before approval) might have expired or been sold, so design for that.

**Recommendation:** For critical workflows, persist state after every step:

```typescript
const result = await workflow.run(async ({ steps, step }) => {
  const payment = await steps.charge();
  await persistWorkflowState(workflowId, collector.getResumeState());  // Checkpoint

  const approval = await step('approval', approvalStep);
  await persistWorkflowState(workflowId, collector.getResumeState());  // Checkpoint

  return await steps.fulfill();
});
```

**Step Return Value Guidance:**

Since step return values are serialized and persisted, be intentional about what you return:

| Do | Don't |
|----|-------|
| Return IDs and minimal immutable data (`{ paymentId, reservationId }`) | Return full domain objects with nested data |
| Ensure values are JSON-serializable | Return functions, `Date` objects (use ISO strings), or circular references |
| Store references to secrets (`secretId`) | Store actual secrets, tokens, or PII in state |
| Version your workflow state schema | Assume old persisted states will deserialize correctly after deploys |

```typescript
// Good: Minimal, stable return value
const payment = await steps.charge({ amount });
// payment = { id: 'pay_123', status: 'succeeded' }

// Bad: Large object with sensitive data and unstable shape
const payment = await steps.chargeAndReturnEverything({ amount });
// payment = { id: '...', card: { last4: '4242', ... }, customer: { email: '...' }, ... }
```

For long-running workflows, consider adding a `workflowVersion` field to your persisted state and implementing a migration strategy when your step return shapes change between deploys.

---

## Combining Patterns

These patterns compose:

```typescript
const orderFulfillment = createSagaWorkflow('order-fulfillment', {
  validateOrder,
  reserveInventory,
  releaseInventory,
  chargePayment,
  refundPayment,
  createShipment,
  cancelShipment,
  notifyCustomer,
});

const result = await orderFulfillment.run(async ({ steps, step, deps }) => {
  // Validation (no compensation needed)
  const order = await steps.validateOrder({ orderId });

  // Reserve inventory with compensation
  const reservation = await step(
    'reserve-inventory',
    () => deps.reserveInventory({ items: order.items }),
    { compensate: (r) => deps.releaseInventory({ reservationId: r.id }) }
  );

  // Charge payment with compensation
  const payment = await step(
    'charge-payment',
    () => deps.chargePayment({ amount: order.total }),
    { compensate: (p) => deps.refundPayment({ paymentId: p.id }) }
  );

  // Create shipment with compensation
  const shipment = await step(
    'create-shipment',
    () => deps.createShipment({ order, reservation }),
    { compensate: (s) => deps.cancelShipment({ shipmentId: s.id }) }
  );

  // Notify customer (no compensation - can't un-send)
  await steps.notifyCustomer({ email: order.customerEmail, shipment });

  return { order, shipment, payment };
});
```

---

## Keep the Diagram in the Build

A workflow diagram drawn by hand is out of date by the second pull request. Generate it from the code instead, and fail the build when the committed copy drifts:

```typescript
// scripts/write-machines.ts: run by `pnpm contracts`, checked by a test
import { writeFileSync } from 'node:fs';
import { analyze, renderMachineJSON } from 'awaitly-analyze';

const machine = renderMachineJSON(analyze('src/checkout/checkout.ts').single());
writeFileSync('docs/machines/checkout.json', `${JSON.stringify(machine, null, 2)}\n`);
```

```typescript
// checkout.machine.test.ts
it('the committed checkout diagram matches the code', () => {
  const machine = renderMachineJSON(analyze('src/checkout/checkout.ts').single());
  expect(readFileSync('docs/machines/checkout.json', 'utf8')).toBe(`${JSON.stringify(machine, null, 2)}\n`);
});
```

The output is XState MachineJSON, so anything that reads XState can draw it. [autovisualizer](https://github.com/jagreehal/autovisualizer) draws it in docs with one script tag and lets readers step through it, as in the chart above:

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/autovisualizer@0.10.0/public/embed/embed.js"></script>
<auto-visualizer src="/machines/checkout.json"
  walkthrough='[{"event":{"type":"xstate.done.actor","actorId":"chargePayment"},"note":"payment taken"}]'>
</auto-visualizer>
```

A machine given as JSON is drawn without running any code, so it works on a static docs site. The same project ships a GitHub Action that comments on each pull request touching a machine with a before → after chart, and flags a state or transition that went away. A step removed from a workflow becomes a picture in review, not a line in a diff.

The [worked example](https://github.com/jagreehal/production-api-design-patterns) generates its `saveCourse` workflow this way, and its contract test fails when the committed chart is stale.

## The Summary

| Scenario                   | Pattern              | APIs                                       |
| -------------------------- | -------------------- | ------------------------------------------ |
| Linear multi-step          | `createWorkflow`     | `steps.fn()`, `step('id', fn)`             |
| Multi-step with rollback   | `createSagaWorkflow` | `step('id', action, { compensate })`       |
| Independent parallel calls | `createWorkflow`     | `allAsync()`, `step.allSettled()`          |
| First success wins         | `createWorkflow`     | `anyAsync()`                               |
| High-volume processing     | `processInBatches`   | Rate limits, checkpoints                   |
| Human approval             | `createApprovalStep` | `isPendingApproval()`, `injectApproval()`  |

---

## The Rules

1. **Use `createWorkflow` for linear composition.** Errors propagate on their own; awaitly infers the union of possible errors from the steps you call.

2. **Use sagas when you need compensation.** Each step declares both action and undo. Compensations run in reverse order (LIFO).

3. **Make side-effecting steps idempotent.** Use idempotency keys when combining retries with operations like payment charging. Financial operations require it.

4. **Persist state after each step for critical workflows.** Without checkpoints, a crash loses progress and may cause duplicate side effects on restart. For financial or long-running workflows, save `collector.getResumeState()` after every step completion.

5. **Return minimal, stable values from steps.** awaitly serializes step return values into workflow state. Return IDs and small immutable data, not full objects, secrets, or PII.

6. **Use parallel operations for independent calls.** `allAsync` for mandatory data; `step.allSettled` when you need all errors reported. Add `step.retry('id', ...)` and `step.withTimeout('id', ...)` from [Resilience Patterns](..//resilience) when needed.

7. **Respect rate limits with `processInBatches`.** Avoid overwhelming downstream systems. Use cursor-based checkpoints for resume capability.

8. **Make approval workflows testable.** Inject approvals in tests instead of waiting for humans.

9. **Generate the diagram from the code.** Commit the machine awaitly-analyze writes, and let a test fail when it drifts.

---

## What's Next

We've built workflows that handle failures across many steps. When something goes wrong in production, how do we trace what happened?

Workflows emit events as they execute:

```typescript
const checkout = createWorkflow(
  'checkout',
  { chargePayment, reserveInventory, createOrder },
  {
    onEvent: (event) => {
      // { type: 'step_complete', stepKey: 'chargePayment', durationMs: 150, ... }
      // { type: 'step_error', stepKey: 'reserveInventory', error: 'OUT_OF_STOCK', ... }
    },
  }
);
```

awaitly also emits OpenTelemetry spans for runs, steps, retries, and saga compensations out of the box (`AWAITLY_TELEMETRY=0` turns them off). Raw events and spans still leave gaps. You need distributed traces that show which step took 5 seconds, which saga compensation ran, and where the bottleneck is.

How do we connect these events to our observability stack?

Before that, one broader principle explains *why* composing functions into workflows works.

---

*Next: [Composition Patterns](..//composition). Building extensible systems from small pieces.*
