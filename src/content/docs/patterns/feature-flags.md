---
title: "Feature Flags"
description: "Put every risky change behind a release flag you can turn off without a deploy, keep per-client entitlements out of the token, read one snapshot per request, flush it on change, and record which flags each request saw."
---

*Use this page when you ship a change you may need to turn off, when clients pay for different features, or when you need to know what a customer had switched on at the moment something went wrong.*

A flag is runtime data. You change it while the process runs, so it does not belong in the startup [configuration](../configuration) you validate once and freeze. This page covers two kinds of flag and the rules they share.

| Kind | Lives for | Decided by | Example |
|---|---|---|---|
| **Release flag** | Until the change is on for everyone | The team shipping the change | `new-checkout` at 5% of traffic |
| **Entitlement** | As long as the client's plan | The client's contract | Acme has `bulk-payments` |

---

## Ship Changes Behind a Release Flag

Guard each change you might need to undo: a new feature, a rewrite of a hot path, a fix to behaviour customers rely on. The flag gives you two things a deploy cannot:

- **A staged rollout.** Turn the change on for staff, then a small cohort, then everyone, and watch errors and latency between steps.
- **A switch you can flip.** Turning a flag off takes seconds. Rolling back a deploy takes a pipeline run and may undo other changes.

Pass the flag in as a dependency, like any other [config chosen at wiring time](../functions), and test both values:

```typescript
export async function checkout(args: { cart: Cart }, deps: { flags: Snapshot; pricing: Pricing }) {
  return deps.flags.flags['new-checkout'] ? newCheckout(args, deps) : legacyCheckout(args, deps);
}

it.each([true, false])('totals the cart with new-checkout %s', async (on) => {
  const result = await checkout({ cart }, { flags: snapshotWith({ 'new-checkout': on }), pricing });
  expect(result.total).toBe(4_200);
});
```

Give each release flag an owner and a removal date when you add it. Once it has been on for everyone for a release, delete the flag and the losing branch in one PR. A flag that stays on everywhere is a branch nobody tests.

## Keep Entitlements Out of the Token

The JWT is on every request already, so putting the client's features in it is tempting. You cannot change a token after you issue it, so a revoked feature stays on until the token expires. Let the token say who the caller is, and read what they may do from a source you can change.

## Read One Snapshot per Request

Read every flag for the client at once, cache the result as one snapshot, and use that snapshot for the whole request:

```typescript
type Snapshot = {
  clientId: string;
  version: number;
  fetchedAt: string;
  flags: Record<FlagKey, boolean>; // every key in the catalog, so a missing one cannot read as off
};
```

A request that reads flags one at a time can see an old value for one decision and a new value for the next. One snapshot gives one consistent answer, and the version tells you which answer it was.

When the flag source fails, fail the read. Treating an outage as "everything off" revokes every paid feature at once, and caching that answer keeps it revoked after the source recovers.

## Flush on Change, and Guard the Race

When an admin changes a flag, write the source first, then flush that client's snapshot so the next request reads the new value. Keep a TTL (five minutes, say) as a backstop for a flush that gets lost, not as the way changes arrive.

One race undoes this. A request misses the cache and starts reading the old value. An admin flips the flag and flushes. The read finishes and caches the old value, which now lasts until the TTL. Store snapshots under an epoch that each flush moves on:

```typescript
export async function readFlags(args: { clientId: string }, deps: FlagDeps): Promise<Snapshot> {
  const epoch = (await deps.cache.get(`epoch:${args.clientId}`)) ?? 'initial';
  const key = `${args.clientId}@${epoch}`;
  const hit = await deps.cache.get(key);
  if (hit) return hit;
  const snapshot = await deps.source.readAll(args); // throws on an outage
  await deps.cache.set(key, snapshot, SNAPSHOT_TTL_MS);
  return snapshot;
}

export async function flush(args: { clientId: string }, deps: FlagDeps): Promise<void> {
  await deps.cache.set(`epoch:${args.clientId}`, crypto.randomUUID());
  await deps.changes.publish(args);
}
```

A read that started before the flush writes under the old epoch, and no later read looks there. Write a test that holds the source read open, flushes, then releases it, and asserts the next read sees the new value. Delete the epoch and that test fails.

After a flush, every open request for that client misses at once. Share one in-flight read per client and epoch, so a flush does not turn into a burst of reads against the source.

## Tell Open Screens

A page that is already open keeps its old snapshot until something tells it. Publish each flush and push it to the client's open pages over server-sent events. Subscribe before you tell the page it is connected, and have the page refetch on connect and on every reconnect. A page that only listens misses a change made between loading and subscribing.

## Record What Was On

When a customer reports a problem, the first question is what they had switched on. Put the client id, the snapshot version, its age and whether it came from the cache on the request span. Record each decision as an OpenTelemetry `feature_flag.evaluation` event with `feature_flag.key`, `feature_flag.result.value` and `feature_flag.provider.name`, off values included. The trace for that request then answers the question. [Observability with OpenTelemetry](../opentelemetry) covers the span and log setup.

---

## Worked Example

[live-feature-flags-sse](https://github.com/jagreehal/live-feature-flags-sse) runs every rule on this page: per-client snapshots behind `FlagSource`, `FlagCache` and `FlagChanges` ports, with local, OpenFeature and PostHog sources; the epoch guard with its race tests; SSE updates proven by a Playwright test that flips a flag and asserts the open page redrew without a reload; and `feature_flag.evaluation` events recorded with autotel.

## Related Patterns

- [Configuration at Startup](../configuration) covers the config that does not change while the process runs.
- [Functions Over Classes](../functions) passes the snapshot in as a dependency, so a test can set either value.
- [Observability with OpenTelemetry](../opentelemetry) records the flag decisions on each request's trace.
- [CI Gates and Triage](../ci-gates) decides what blocks a merge; a release flag decides who sees the change after it.
