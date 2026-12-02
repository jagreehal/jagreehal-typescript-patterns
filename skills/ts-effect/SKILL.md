---
name: ts-effect
description: "Use when building or testing an Effect v4 application: services and layers as the unit of dependency injection, test layers (stub, scripted, in-memory, failing), HttpApi handlers, Promise-based SDK callbacks, per-request platform values such as waitUntil, and typed errors."
---

## Services Are the Deps

In Effect, `fn(args, deps)` becomes a service: a name and a shape, which code asks for and a layer provides. Code that imports a client, reads `process.env` or calls `fetch` directly cannot be tested without module mocking. Code that asks for a service runs unchanged on a test layer.

Put the layers on the service class, the way the code reads them:

```typescript
import { Context, Data, Effect, Layer } from 'effect';

export class QueryFailed extends Data.TaggedError('QueryFailed')<{ readonly message: string }> {}

export class Telemetry extends Context.Service<
  Telemetry,
  { readonly callTool: (tool: string, args: Args) => Effect.Effect<JsonValue, QueryFailed> }
>()('Telemetry') {
  /** The real backend, connected on first use. */
  static readonly layer = Layer.sync(Telemetry, () => {
    const client = lazyClient();
    return {
      callTool: (tool, args) =>
        Effect.tryPromise({ try: async () => call(await client(), tool, args), catch: queryFailed }),
    };
  });
}
```

Business code asks for it:

```typescript
export const runQuery = Effect.fn('runQuery')(function* (query: AppQuery) {
  const telemetry = yield* Telemetry;
  return flatten(yield* telemetry.callTool(query.tool, query.args));
});
// Effect<JsonValue, QueryFailed, Telemetry>: the requirement is in the type
```

Name a service for its role (`Telemetry`, `AppStore`, `Llm`), one per thing outside the process: the model, each backend, storage, outbound webhooks. Settings are read inside the live layer, never in business code.

## One Live Layer, Provided Once

Merge the live layers where the application is assembled, and provide them there:

```typescript
export const AppServicesLive = Layer.mergeAll(Llm.layer, Telemetry.layer, PostHog.layer, AppStore.layer);
export type AppServices = Layer.Success<typeof AppServicesLive>;
```

The compiler then lists every place that still needs a service. Treat each error as a seam to wire, not to cast away.

## Test Layers

The test runs the real code. Only the services change:

| Layer | Use for | Built with |
|---|---|---|
| Stub | A fixed answer | `Layer.succeed(Service, { ... })` |
| Scripted | A sequence of answers, recording each call (a model, a flaky API) | `Layer.succeed` over a closure with a queue and a log |
| In-memory | State that round-trips (a store) | `Layer.sync`: fresh state each time the layer is built |
| Failing | The sad path | `Effect.fail(new QueryFailed(...))` in the stub |
| Disabled | A feature turned off | `static readonly disabled = Layer.succeed(...)` |

```typescript
/** A model that answers with `replies` in order and records what it was told. */
export const scriptedLlm = (replies: string[]) => {
  const conversations: Message[][] = [];
  const remaining = [...replies];
  const layer = Layer.succeed(Llm, {
    // suspend: record and take a reply each time the effect runs, so a retry gets the next one
    complete: (messages) =>
      Effect.suspend(() => {
        conversations.push([...messages]);
        const reply = remaining.shift();
        return reply === undefined ? Effect.die(new Error('No scripted replies left')) : Effect.succeed(reply);
      }),
  });
  return { layer, conversations };
};

it('sends a reply that is not a plan back to the model', async () => {
  // Arrange
  const llm = scriptedLlm(['Let me think first.', PLAN]);
  const services = Layer.mergeAll(llm.layer, fixedTelemetry({ aggregate_spans: ROWS }), PostHog.disabled);

  // Act
  const plan = await Effect.runPromise(planApp('failed transfers').pipe(Effect.provide(services)));

  // Assert
  expect(llm.conversations[1]?.at(-1)?.content).toMatch(/^That was not a valid plan/);
  expect(plan.state.byCorridor).toHaveLength(2);
});
```

For HTTP you do not own, keep the live layer and answer its requests with MSW (see ts-testing-external).

## HttpApi Handlers

A handler's own requirements become requirements of each request, not of the layer. `Layer.provide(AppServicesLive)` on the API then leaves the server still asking for the services. Capture them once, when the group is built, and give them to every handler:

```typescript
export const AppsLive = HttpApiBuilder.group(Api, 'apps', (handlers) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<AppServices>();
    const withServices =
      <Args, A, E>(handler: (args: Args) => Effect.Effect<A, E, AppServices>) =>
      (args: Args) =>
        handler(args).pipe(Effect.provideContext(services));
    return handlers.handle('list', withServices(() => AppStore.use((store) => store.list)));
  }),
);
// ...and provide AppServicesLive to the API layer, once
```

Avoid `HttpRouter.provideRequest` for these: it builds the layer per request, and a connection or cache in it starts again on every call.

## Callbacks From Promise-Based SDKs

Bot frameworks, MCP servers and webhooks call you with a Promise-based callback. Build one runtime from the layer and run each callback on it:

```typescript
export const createBot = (config: BotConfig, answers: Layer.Layer<SlackAnswers>) => {
  const runtime = ManagedRuntime.make(answers); // built once, not per message
  bot.onNewMention(async (thread, message) => {
    const exit = await runtime.runPromiseExit(
      SlackAnswers.use((service) => service.card(message.text)).pipe(
        Effect.tapCause((cause) => Effect.logError('Mention not answered', cause)),
        Effect.withSpan('slackBot.answerMention'),
      ),
    );
    if (Exit.isFailure(exit)) return thread.post(`I couldn't answer: ${reasonOf(Cause.squash(exit.cause))}`);
    return thread.post(exit.value);
  });
};
```

- `runPromiseExit`, not `runPromise` with `Effect.result`: a defect (a thrown bug) is not a failure, rejects `runPromise`, and is lost with the promise.
- The layer passed in includes the telemetry layer, or the callback's spans and logs go nowhere.
- `Cause.squash` returns a typed failure that need not be an `Error`. Read its `message` with a schema, not `instanceof Error`.

## Per-Request Platform Values

A value the platform gives each request (Vercel's `waitUntil`, a request id) belongs in a `Context.Reference` with a safe default, read at the entry point and passed in with the request:

```typescript
export const WaitUntil = Context.Reference<(promise: Promise<unknown>) => void>('WaitUntil', {
  defaultValue: () => () => {}, // a long-running Node server keeps running anyway
});

// vercel.ts: read while the request's async context certainly exists
export default async (request: Request) => {
  const waitUntil = requestContext()?.waitUntil;
  return handler(request, waitUntil ? Context.make(WaitUntil, waitUntil) : undefined);
};

// handler
const waitUntil = yield* WaitUntil;
```

A helper that looks the value up from async-local storage inside a fiber can find no context, return `undefined`, and quietly do nothing.

## Typed Errors at Every Promise

- `Effect.tryPromise({ try, catch })`, never the short form: the short form collapses errors to `Cause.UnknownError`.
- Every `Data.TaggedError` carries a `message`, so failed spans and user-facing reports say what failed.
- No `Promise.all` inside `Effect.gen`: use `Effect.all` with `concurrency`, which keeps interruption and typed errors.
- Run effect-analyzer's lint with a baseline in CI and in a Stop hook, so new findings fail the change that adds them.

## Rules

1. Every dependency outside the process is a `Context.Service` with its live layer as a static on the class. Business code asks for services; it never imports clients or reads settings.
2. Merge live layers into one `AppServicesLive` and provide it once, where the app is assembled.
3. Tests run the real code on test layers: stub, scripted with a recorder, in-memory (`Layer.sync`), failing, disabled. No module mocking.
4. In HttpApi groups, capture services with `Effect.context` at build time and provide them to each handler. Don't use `provideRequest` for stateful layers.
5. Promise-based callbacks run on one `ManagedRuntime`, with `runPromiseExit`, their own span, and a reply for failures and defects alike.
6. Per-request platform values are `Context.Reference`s, read at the entry point and passed with the request.
7. `tryPromise` always has a `catch`; tagged errors always have a `message`; `Effect.all` replaces `Promise.all`.
