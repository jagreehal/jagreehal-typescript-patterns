---
title: Testing Levels
description: Give unit, integration, component, and executable story tests one job each so the suite stays fast and avoids duplicate coverage.
---

_Previously: [Testing & Testability](../testing/). That pattern makes dependencies explicit. This pattern decides which test should exercise each dependency._

*Use this page when you are deciding where a new test belongs, or a suite has two levels proving the same thing.*

Teams lose time when test levels overlap. A browser test checks a loading state that a component test covers. An integration test repeats a parsing rule from a unit test. Three test files keep separate copies of the same API response.

**Each additional test must catch a distinct, plausible failure.** Four levels, each with one owner, are a practical way to apply that rule. They are a default, not a law: when a higher-level test catches a failure the cheaper one cannot, keep it.

## Four Levels, Four Owners

| Level | Tooling | Owns | Keep out |
| --- | --- | --- | --- |
| **Unit** | Vitest | Pure logic | Network, DOM, orchestration |
| **Integration** | Vitest and MSW | Orchestration and upstream contracts | Visual states, navigation |
| **Component** | Vitest browser mode and Storybook | The state matrix of one surface | Routing, full user journeys |
| **Executable story** | Playwright | One user journey in a browser | Helper truth tables, full state matrices |

A **surface** is one user-facing area that can render several states without navigation. A chat panel may show empty, loading, streaming, result, and error states.

A **journey** follows a user over time. It starts with intent, crosses one or more system seams, and ends with an outcome the user can observe.

## Pick the Shallowest Owner

```mermaid
flowchart TD
    B[A behaviour to prove] --> Q1{Pure logic with<br/>no UI or network?}
    Q1 -->|yes| U[Unit<br/>Vitest]
    Q1 -->|no| Q2{Orchestration across modules<br/>or an upstream contract?}
    Q2 -->|yes| I[Integration<br/>Vitest and MSW]
    Q2 -->|no| Q3{States and interactions<br/>on one surface?}
    Q3 -->|yes| C[Component<br/>Storybook]
    Q3 -->|no| Q4{A user journey<br/>in a real browser?}
    Q4 -->|yes| E[Executable story<br/>Playwright]
    Q4 -->|no| R[Keep it at integration<br/>or redefine the behaviour]
```

An HTTP contract with no user journey stays at the integration level. The final branch asks you to refine the test boundary rather than send leftover behaviour to Playwright.

"Shallowest" means the cheapest *reliable* evidence over the life of the code, not the fastest runner today. Don't extract a helper only so a test can move down: an interface that exists for the test is a cost, and a slightly broader test that survives refactoring can be cheaper to keep.

If two levels claim the same behaviour, move the test down. Keep the higher-level test when risk crosses levels, such as an authentication redirect through its callback or a streamed API response reaching the rendered component.

## Level 1: Unit Tests Own Pure Logic

Unit tests cover functions with no network or UI. Give the function inputs and check its output.

```typescript
import { describe, expect, it } from 'vitest';
import { quoteTrip } from './booking-tool';

describe('quoteTrip', () => {
  it('flags a route that exceeds the budget', () => {
    const quote = quoteTrip('New York', 'San Francisco', 250);

    expect(quote).toMatchObject({
      estimatedCost: 320,
      fitsBudget: false,
    });
  });
});
```

Use unit tests for parsing, arithmetic, validation rules, and state-free helpers. Move a test to the integration level when it needs several modules or an adapter.

## Level 2: Integration Tests Own Orchestration

Integration tests run production code across a seam. Replace the service beyond that seam with a controlled adapter.

This example runs the real `getWeather` function, including `fetch` and response parsing. MSW controls the external provider:

```typescript
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { getWeather, WeatherApiResponse } from './weather-tool';

const providerResponse = {
  nearest_area: [{ areaName: [{ value: 'Lisbon' }] }],
  current_condition: [{ temp_F: '72', weatherDesc: [{ value: 'Sunny' }] }],
};

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

it('maps the provider response to the application type', async () => {
  server.use(
    http.get('https://wttr.in/:location', () =>
      HttpResponse.json(providerResponse),
    ),
  );

  await expect(getWeather('Lisbon')).resolves.toEqual({
    location: 'Lisbon',
    temperature: 72,
    condition: 'Sunny',
  });
});

it('keeps the fixture aligned with the provider contract', () => {
  expect(() => WeatherApiResponse.parse(providerResponse)).not.toThrow();
});
```

The contract assertion catches fixture drift. Add a failure case for status mapping, timeouts, or malformed responses when your adapter handles them.

## Level 3: Component Tests Own a Surface

Treat each Storybook story as one state in a component's variation matrix. Keep the router and application journey outside the story.

Separate two questions: who owns the state, and who owns the claim about it. A state someone would open belongs in the catalogue as a story. The assertion about it can live in a Vitest browser-mode test that mounts the story through `composeStories`, so the fixture exists once:

```tsx
// WeatherToolPart.stories.tsx — the state, browsable in Storybook
export const Result: Story = {
  args: {
    state: 'output-available',
    location: 'Lisbon',
    temperature: 72,
    condition: 'Sunny',
  },
};
```

```tsx
// WeatherToolPart.test.tsx — the claim, in Vitest browser mode
import { composeStories } from '@storybook/react-vite';
import { beforeAll, expect, test } from 'vitest';
import { page } from 'vitest/browser';

// Deferred: a top-level stories import runs meta's fn() spies before Vitest
// has a suite, and collection fails with "failed to find the current suite".
const load = async () => composeStories(await import('./WeatherToolPart.stories'));
let stories: Awaited<ReturnType<typeof load>>;

beforeAll(async () => {
  stories = await load();
});

test('a completed call shows the temperature and the condition', async () => {
  await stories.Result.run();

  await expect.element(page.getByText(/72°F/)).toBeInTheDocument();
  await expect.element(page.getByText(/Sunny/)).toBeInTheDocument();
});
```

Both run in a real browser with the production stylesheet. Keep `expect` inside a story's `play` function when the interaction is the thing worth replaying, such as a stream arriving. A fixture that only proves a technical claim nobody browses can skip the story and live in the test alone.

Add stories for meaningful states such as loading, result, and error. Test interactions that stay inside the component. Let Playwright own navigation between surfaces.

## Level 4: Executable Stories Own Journeys

An executable story is an end-to-end journey test. The name describes its purpose; the conventional `e2e/` directory describes its scope.

Playwright proves browser wiring and user-visible outcomes. Run the real application and the real APIs your team owns wherever the test environment permits it. Use a real database with isolated test data. Control a third-party service at its boundary when live calls would add cost, rate limits, or unstable results.

```typescript
import { expect, test } from '@playwright/test';

test('a traveller asks about weather and receives packing advice', async ({
  page,
}) => {
  await page.goto('/');

  await page.getByLabel('Message').fill(
    'What should I pack for Lisbon this weekend?',
  );
  await page.getByRole('button', { name: 'Send' }).click();

  await expect(
    page.getByRole('button', { name: /weather.*completed/i }),
  ).toBeVisible();
  await expect(page.getByText(/Lisbon/i)).toBeVisible();
});
```

This test calls the application's real chat API. The component suite covers each weather-card state. The browser test checks that the browser, API, orchestration, and rendered result work together.

Assert exact fields when a sandbox or test adapter provides a known payload. With an uncontrolled live provider, assert stable contract properties and the user-visible outcome instead of volatile values such as the current temperature.

## Mock at the Seam You Do Not Own

Choose the mock boundary from the responsibility of the test:

| Test | Run for real | Control |
| --- | --- | --- |
| Unit | Pure function | Function inputs |
| Integration | Orchestration and adapters | Model or upstream service |
| Component | Component rendering and local interaction | Props or the component API boundary |
| Executable story | Browser, first-party APIs, and application journey | Third-party service when a live call adds cost or instability |

Keep shared fixtures in one place when two test levels need the same payload. Storybook and Playwright can share a chat-stream builder. Integration tests can share an HTTP response fixture and validate it against the boundary schema.

Sharing stops fixtures drifting apart, but it also lets every level agree on the same mistake. If the shared fixture is the only evidence of a contract, nothing fails when the real upstream changes. Keep at least one independent check at the real boundary, sized to the risk: the schema assertion above, a provider sandbox, a periodic re-record, or for a model, evaluations and a loosely-asserting live smoke test.

## Examples and Properties

Level is one axis: how much of the system a test runs. Style is another. An example-based test pins a named case. A property-based test states a rule for any input or sequence of actions and lets a generator such as fast-check search for a counterexample: "no viewer ever sees another agency's row", "sorting returns the same rows in order". The level still decides where the claim lives; properties are usually cheapest at the unit level, over the same pure functions the examples cover.

## Choose an Executable Story API Mode

Executable stories must use real first-party APIs wherever the test environment can support them: browser to application API, through orchestration, to a test database. Seed the records that the journey needs and remove them after the test.

Control third-party providers through a sandbox or a test adapter inside the running server. The browser still calls the real application API, so the journey covers the first-party path.

A large suite can record its third-party calls against the sandbox once and replay them on every run, which keeps it fast and stops a slow provider from failing it. Re-record on a schedule, so the recordings cannot drift from the provider unnoticed.

Use a Playwright route mock as a fallback when CI cannot run the application API or when the test must force a browser-facing transport failure:

```typescript
await page.route('**/api/chat', async (route) => {
  await route.fulfill({
    status: 200,
    contentType: 'text/event-stream',
    body: weatherReply({ location: 'Lisbon', temperature: 72 }),
  });
});
```

This route replaces the first-party API and gives less integration confidence than the real path. Keep it for narrow browser cases.

Use HAR replay for a captured production failure or a conversation whose exact request and response matter. A HAR preserves an HTTP exchange. [Point-in-Time Capture](../point-in-time-capture/) preserves the business inputs behind a decision. Both give you evidence from the time of the event, but they answer different questions.

Keep core journeys on real first-party APIs. Use authored route mocks and HAR files for narrow cases where control adds more confidence than a live remote call.

## Place Tests by Owner

This guide follows the co-location pattern from [Functions Over Classes](../functions/). Unit and integration tests sit beside their source. Storybook stories sit beside their components. Browser journeys stay in `e2e/`.

```text
src/
  tools/
    booking-tool.ts
    booking-tool.test.ts          level 1: unit
    weather-tool.ts
    weather-tool.int.test.ts      level 2: integration
  client/
    WeatherToolPart.tsx
    WeatherToolPart.stories.tsx   level 3: component
e2e/
  chat.story.spec.ts              level 4: executable story
  record-replay/
    chat.story.spec.ts            level 4: captured journey
```

Some repositories centralise unit and integration tests under `tests/unit/` and `tests/integration/`. That layout works when the team applies it with consistency. File suffixes and CI commands should still expose each test's owner.

## Related Patterns

- [Testing & Testability](../testing/) covers explicit dependency injection and local test doubles.
- [Testing External Infrastructure](../testing-external-services/) covers real test infrastructure, provider sandboxes, MSW, and HTTP mocks.
- [Browser Journeys](../browser-journeys/) covers the Playwright specifics for level 4: locators, premature-pass races, error observability, isolation.
- [Test Quality](../test-quality/) covers reviewing a new test and proving the suite would notice a fault.
- [CI Gates and Triage](../ci-gates/) covers what blocks a merge and how to sort a red run.

_Next: [Testing External Infrastructure](../testing-external-services/). Choose real instances, sandboxes, or controlled responses for each external boundary._
