---
name: ts-feature-flags
description: "Use when adding release flags or per-client entitlements to a TypeScript service: staged rollouts, kill switches, snapshot caching with flush on change, live updates over SSE, and recording flag decisions in OpenTelemetry."
---

## Two Kinds

| Kind | Lives for | Example |
|---|---|---|
| Release flag | Until the change is on for everyone | `new-checkout` at 5% |
| Entitlement | As long as the client's plan | Acme has `bulk-payments` |

## Rules

1. Put each change you might need to undo behind a release flag: staged rollout, and a switch that takes seconds instead of a redeploy.
2. Pass flags in `deps` and test both values. Give each release flag an owner and a removal date; delete the flag and the losing branch in one PR.
3. Keep entitlements out of the JWT. The token says who the caller is; a revoked feature in a token lasts until it expires.
4. Read every flag for the client at once into one snapshot `{ clientId, version, fetchedAt, flags }` and use it for the whole request. The snapshot holds every catalog key, so a missing key cannot read as off.
5. Fail the read when the source fails. Never cache an outage as "all off".
6. On change, write the source first, then flush the client's snapshot. A TTL is a backstop, not the update path.
7. Cache snapshots under a per-client epoch that each flush replaces, so a read that a flush overtook writes where no reader looks. Test it: hold a read open, flush, release, assert the new value.
8. Share one in-flight read per client and epoch, so a flush does not become a burst of source reads.
9. Push flushes to open pages over SSE. Subscribe before sending `ready`; the page refetches on `ready` and on every reconnect.
10. Put `client.id`, `flags.version`, snapshot age and cache hit or miss on the request span. Record each decision as a `feature_flag.evaluation` event (`feature_flag.key`, `feature_flag.result.value`, `feature_flag.provider.name`), off values included.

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

Worked example: [live-feature-flags-sse](https://github.com/jagreehal/live-feature-flags-sse).
