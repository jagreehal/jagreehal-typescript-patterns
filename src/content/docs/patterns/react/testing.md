---
title: "Testing and MSW"
description: "Test only where it pays: pure domain logic heavily, components where the logic is real, and MSW for deterministic network in Vite."
sidebar:
  order: 10
---

*Use this page when you are writing a React test or setting up MSW.*

Part of the [React Architecture](../) guide, which is framework-agnostic: Next.js, TanStack Start, Astro, Remix, Vite SPA.

---

## Testing Philosophy: Only When It Pays

- **Unit test** pure domain logic heavily.
- **Component tests** only where valuable:
  - complex UI logic
  - high-risk flows
  - historically flaky/buggy components
- **E2E tests** for critical user journeys.
- Stories show states and tests own the claims: see [Storybook-First Development](../storybook#stories-show-states-tests-own-claims).

Avoid low-value tests:

- snapshot spam
- shallow render tests that assert implementation details
- tests that duplicate type checking

### Example: Testing Pure Domain Logic

```ts
// domain/pricing.test.ts
import { describe, it, expect } from 'vitest';
import { calculateDiscount, calculateTotal } from './pricing';

describe('calculateDiscount', () => {
  it('applies percentage discount correctly', () => {
    expect(calculateDiscount(100, { type: 'percentage', value: 20 })).toBe(80);
  });

  it('applies fixed discount correctly', () => {
    expect(calculateDiscount(100, { type: 'fixed', value: 15 })).toBe(85);
  });

  it('does not allow negative totals', () => {
    expect(calculateDiscount(10, { type: 'fixed', value: 50 })).toBe(0);
  });

  it('handles edge case: 100% discount', () => {
    expect(calculateDiscount(100, { type: 'percentage', value: 100 })).toBe(0);
  });
});

describe('calculateTotal', () => {
  it('sums items correctly', () => {
    const items = [
      { price: 10, quantity: 2 },
      { price: 15, quantity: 1 },
    ];
    expect(calculateTotal(items)).toBe(35);
  });

  it('returns 0 for empty cart', () => {
    expect(calculateTotal([])).toBe(0);
  });
});
```

### Example: Component Test for Complex Logic

```tsx
// Only test components with non-trivial logic
// MultiStepForm.test.tsx
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MultiStepForm } from './MultiStepForm';

describe('MultiStepForm', () => {
  it('progresses through steps correctly', async () => {
    const onComplete = vi.fn();
    render(<MultiStepForm onComplete={onComplete} />);

    // Step 1: Personal Info
    expect(screen.getByText(/step 1 of 3/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/name/i), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: /next/i }));

    // Step 2: Address
    expect(screen.getByText(/step 2 of 3/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/street/i), '123 Main St');
    await userEvent.click(screen.getByRole('button', { name: /next/i }));

    // Step 3: Review
    expect(screen.getByText(/step 3 of 3/i)).toBeInTheDocument();
    expect(screen.getByText(/alice/i)).toBeInTheDocument();
    expect(screen.getByText(/123 main st/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(onComplete).toHaveBeenCalledWith({
      name: 'Alice',
      street: '123 Main St',
    });
  });

  it('allows going back to previous steps', async () => {
    render(<MultiStepForm onComplete={vi.fn()} />);

    // Go to step 2
    await userEvent.type(screen.getByLabelText(/name/i), 'Alice');
    await userEvent.click(screen.getByRole('button', { name: /next/i }));

    // Go back
    await userEvent.click(screen.getByRole('button', { name: /back/i }));
    expect(screen.getByText(/step 1 of 3/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/name/i)).toHaveValue('Alice'); // Data preserved
  });
});
```

---

## MSW + Vite

### MSW: Required for Storybook and Integration Tests

MSW is required wherever a story or test would otherwise reach the network: it gives you deterministic stories and tests. The examples use MSW 3, which needs Node.js 22 or later: `http` and `HttpResponse` come from `msw/http`, `delay` from `msw/utils/delay`, and `onUnhandledFrame` replaces `onUnhandledRequest`.

| Use Case | MSW Role |
| -------- | -------- |
| Storybook (data-fetching stories) | Required. No real network in stories. |
| Storybook (a view that takes data and handlers as props) | Not needed: no fetch occurs. |
| Integration tests | Required. Simulate edge cases deterministically. |
| Local dev "mock mode" | Optional but useful for offline/backend-less dev. |
| Production | Never. |

### Example: MSW Handler Setup

```ts
// mocks/handlers.ts
import { http, HttpResponse } from 'msw/http';
import { delay } from 'msw/utils/delay';
import type { User, Product } from '@/types';

// Mock data -use incrementing IDs for deterministic tests
let nextId = 3;
let users: User[] = [
  { id: '1', name: 'Alice', email: 'alice@example.com' },
  { id: '2', name: 'Bob', email: 'bob@example.com' },
];

// Reset between tests/stories to prevent state leakage
export function resetMockDb() {
  nextId = 3;
  users = [
    { id: '1', name: 'Alice', email: 'alice@example.com' },
    { id: '2', name: 'Bob', email: 'bob@example.com' },
  ];
}

export const handlers = [
  // List users
  http.get('/api/users', () => {
    return HttpResponse.json(users);
  }),

  // Get single user
  http.get('/api/users/:id', ({ params }) => {
    const user = users.find((u) => u.id === params.id);
    if (!user) {
      return HttpResponse.json({ error: 'Not found' }, { status: 404 });
    }
    return HttpResponse.json(user);
  }),

  // Create user -deterministic ID for tests
  http.post('/api/users', async ({ request }) => {
    const body = await request.json() as Omit<User, 'id'>;
    const newUser = { ...body, id: String(nextId++) };
    users.push(newUser);
    return HttpResponse.json(newUser, { status: 201 });
  }),

  // Delete user
  http.delete('/api/users/:id', ({ params }) => {
    const index = users.findIndex((u) => u.id === params.id);
    if (index === -1) {
      return HttpResponse.json({ error: 'Not found' }, { status: 404 });
    }
    users.splice(index, 1);
    return new HttpResponse(null, { status: 204 });
  }),
];

// Overrides, never part of `handlers`: that list stays the happy path.
// A test applies one with `.use()`, a story with `parameters.msw`.
export const errorHandlers = {
  serverError: http.get('/api/users', () => {
    return HttpResponse.json({ error: 'Internal error' }, { status: 500 });
  }),

  slowResponse: http.get('/api/users', async () => {
    await delay(3000);
    return HttpResponse.json(users);
  }),

  networkError: http.get('/api/users', () => {
    return HttpResponse.error();
  }),
};
```

```ts
// Usage: call resetMockDb() to prevent state leakage
// In tests (vitest/jest):
afterEach(() => { resetMockDb(); });

// In Storybook decorator:
decorators: [(Story) => { resetMockDb(); return Story(); }]
```

```ts
// mocks/browser.ts -for the browser: Vitest browser-mode tests and local mock mode
import { setupWorker } from 'msw/browser';
import { handlers } from './handlers';

export const worker = setupWorker(...handlers);
```

```ts
// mocks/server.ts -for tests that run in Node
import { setupServer } from 'msw/node';
import { handlers } from './handlers';

export const server = setupServer(...handlers);
```

```ts
// vitest.setup.ts
import { beforeAll, afterEach, afterAll } from 'vitest';
import { server } from './mocks/server';
import { resetMockDb } from './mocks/handlers';

beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  server.resetHandlers();  // Reset to default handlers
  resetMockDb();           // Reset mock data to prevent test leakage
});
afterAll(() => server.close());
```

Component tests in Vitest browser mode run in the browser, so they use the worker, not the server. Start it once per test file in the browser project's setup file:

```ts
// vitest.component.setup.ts
import { afterEach, beforeAll } from 'vitest';
import { worker } from './mocks/browser';
import { resetMockDb } from './mocks/handlers';

// 'bypass': the browser also requests the page's own modules and assets.
beforeAll(() => worker.start({ onUnhandledFrame: 'bypass', quiet: true }));
afterEach(() => {
  worker.resetHandlers(); // drop this test's overrides
  resetMockDb();
});
```

There is no `worker.stop()`: the page gives each test file its own network, so stopping buys nothing. Keep the worker in its own module (`mocks/browser.ts`) and import it from there. Starting a worker that is already started throws.

```tsx
// UserList.test.tsx
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { worker } from '../mocks/browser';
import { errorHandlers } from '../mocks/handlers';
import { UserListContainer } from './UserListContainer';

test('a failed load offers a retry', async () => {
  worker.use(errorHandlers.serverError);

  await render(<UserListContainer />);

  await expect.element(page.getByRole('button', { name: /try again/i })).toBeVisible();
});
```

Assert what the user sees, not the request. To check that the app sent the right body, make the handler answer as the server would (a 400 for a missing field) and let the UI assertion fail.

The worker needs `mockServiceWorker.js` served. In a Vite app, add `msw({ mode: 'worker-only' })` from `msw/vite`: it serves the script in development and leaves `setupWorker()` to you. Elsewhere, including Storybook's static directory, copy it once with `npx msw init ./public --save`.

### Component Test Mechanics

Give the browser project its own config file with a `name`, load the app's stylesheet in its setup file so visibility and layout match the app, and set `restoreMocks: true`. Exclude `src/**/*.test.tsx` from the Node config.

A view that takes its server call as a prop needs one helper that fills in the usual props and returns the spy:

```tsx
// Members.test.tsx
const renderMembers = async (props: Partial<MembersProps> = {}) => {
  const initialRows = props.initialRows ?? oneOfEachStatus;
  const inviteMembers = vi.fn(props.inviteMembers ?? answerFrom(initialRows));
  await render(<Members locale="en-GB" initialRows={initialRows} {...props} inviteMembers={inviteMembers} />);
  return { inviteMembers };
};

// Locators are lazy, so they can sit at module scope.
const rows = page.getByRole('row');
const dialog = page.getByRole('dialog', { name: 'Invite members' });
```

**A pending state.** Return a promise the test resolves, assert the waiting UI, then answer:

```tsx
test('while an invite is sent its button waits', async () => {
  let answer: (rows: MemberRow[]) => void = () => {};
  await renderMembers({ inviteMembers: () => new Promise((resolve) => { answer = resolve; }) });

  await invite('a@example.com');

  await expect.element(dialog.getByRole('button', { name: 'Invite' })).toBeDisabled();
  answer([]);
  await expect.element(dialog).not.toBeInTheDocument();
});
```

**A count.** `expect.element` takes one locator; poll for a number:

```tsx
await expect.poll(() => rows.elements().length).toBe(26); // header + 25
```

**A download.** Keep the Blob and stop the save, then read what would have been written:

```tsx
test('Download CSV saves the rows the search leaves', async () => {
  const files: Blob[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((file) => {
    if (file instanceof Blob) files.push(file);
    return 'blob:members';
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await renderMembers();
  await page.getByRole('searchbox').fill('amara');

  await page.getByRole('button', { name: 'Download CSV' }).click();

  await expect.poll(() => files).toHaveLength(1);
  expect((await files[0].text()).trim().split('\r\n')).toHaveLength(2); // header + 1
});
```

**The clipboard.** Grant `clipboard-read` and `clipboard-write` in the provider's `contextOptions`, write with `navigator.clipboard.writeText`, and click the app's Paste button. Paste large input; typing thousands of lines takes many seconds.

**Next.js.** Module-scope reads of `process.env` throw in the browser project. `define: { 'process.env': {} }` in the component config gives it the empty object Next does.

### Storybook One-Time Setup (preview.ts)

Add `'msw-storybook-addon'` to `addons` in `.storybook/main.ts`. This wiring file then gives every story MSW + deterministic resets:

```ts
// .storybook/preview.ts
import type { Preview } from '@storybook/react-vite';
import { mswLoader } from 'msw-storybook-addon/csf3';
import { setupWorker } from 'msw/browser';
import { handlers, resetMockDb } from '../src/mocks/handlers';

const preview: Preview = {
  loaders: [
    // Handlers given to setupWorker() are the initial ones: they survive the reset between stories.
    mswLoader(async () => {
      const worker = setupWorker(...handlers);
      await worker.start({ onUnhandledFrame: 'bypass', quiet: true });
      return worker;
    }),
  ],
  decorators: [
    (Story) => {
      resetMockDb();  // Reset before each story
      return Story();
    },
  ],
};

export default preview;
```

Every story now has MSW + deterministic mock state. A story lists its overrides in `parameters.msw`; the loader resets the worker and applies them with `worker.use()`, on top of the happy path. With CSF Next, use `addonMsw()` and a story's `beforeEach({ msw })` instead of the loader and the parameter.

### Vite: Recommended for Dev Tooling, Not an Architectural Dependency

Use Vite for fast dev experience (Storybook builder, TanStack Start, component playgrounds). Don't architect as if Vite is always present. Your code should work with any bundler.

---

## Related Pages

- [Test Quality](../../test-quality) for what makes a test worth having.
- [Browser Journeys](../../browser-journeys) for the tests that leave the component.
- [Simulating Third-Party Services](../../third-party-doubles) for MSW outside React.
