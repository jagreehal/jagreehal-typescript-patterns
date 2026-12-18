---
title: "Storybook-First Development"
description: "Get feature flows working in Storybook before wiring real backends; every screen gets a story per state."
sidebar:
  order: 9
---

*Use this page when you are building a component and want it visible before the API exists.*

Part of the [React Architecture](../) guide, which is framework-agnostic: Next.js, TanStack Start, Astro, Remix, Vite SPA.

---

## Show Don't Tell: Storybook-First Development

> **Philosophy:** Get feature flows working in Storybook before wiring to real backends. You get shorter inspect-and-adapt loops and faster feedback. Stakeholders can see working UI before the API exists.

### Why Storybook-First?

| Traditional Approach | Storybook-First |
| -------------------- | --------------- |
| Build backend → Build frontend → Demo | Build stories with MSW → Demo → Build backend in parallel |
| Feedback after full integration | Feedback on UI/UX immediately |
| Bugs found late | Bugs found early |
| Stakeholder review at end | Stakeholder review throughout |

### Feature Flow Storyboards

For multi-step features (checkout, onboarding, wizards), create **storyboard stories** that demonstrate the entire flow:

```tsx
// features/checkout/Checkout.stories.tsx
import type { Meta, StoryObj } from '@storybook/react-vite';
import { within, userEvent } from 'storybook/test';
import { http, HttpResponse } from 'msw/http';

const meta: Meta<typeof CheckoutFlow> = {
  title: 'Flows/Checkout',
  component: CheckoutFlow,
  parameters: {
    layout: 'fullscreen',
    // MSW handlers for the entire flow
    msw: checkoutHandlers,
  },
};

export default meta;
type Story = StoryObj<typeof CheckoutFlow>;

// Individual step stories for isolated testing
export const Step1_Cart: Story = {};
export const Step2_Shipping: Story = { args: { initialStep: 'shipping' } };
export const Step3_Payment: Story = { args: { initialStep: 'payment' } };
export const Step4_Confirmation: Story = { args: { initialStep: 'confirmation' } };

// The "storyboard": play walks the whole flow so a stakeholder can watch it.
// It reaches each step and asserts nothing; the claims live in Checkout.test.tsx.
export const FullCheckoutFlow: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // Step 1: Review cart
    await userEvent.click(canvas.getByRole('button', { name: /proceed to checkout/i }));

    // Step 2: Enter shipping
    await userEvent.type(canvas.getByLabelText(/street/i), '123 Main St');
    await userEvent.type(canvas.getByLabelText(/city/i), 'Portland');
    await userEvent.click(canvas.getByRole('button', { name: /continue to payment/i }));

    // Step 3: Enter payment
    await userEvent.type(canvas.getByLabelText(/card number/i), '4242424242424242');
    await userEvent.click(canvas.getByRole('button', { name: /place order/i }));
  },
};

// Edge case flows
export const PaymentDeclined: Story = {
  parameters: {
    msw: [
      // A story's list replaces the meta's. First match wins, so the override goes before the defaults
      http.post('/api/orders', () => HttpResponse.json({ error: 'Card declined' }, { status: 402 })),
      ...checkoutHandlers,
    ],
  },
};
```

### Development Workflow

1. **Sketch the flow.** Create empty stories for each step
2. **Build views.** Implement `StepView` components with mock props
3. **Add MSW handlers.** Simulate API responses
4. **Demo to stakeholders.** Get feedback before backend is ready
5. **Wire to real backend.** Replace MSW with real API
6. **Keep stories.** Every story renders in CI as a smoke check. The claims about behaviour live in Vitest browser-mode tests beside them (see below)

Storybook-first lets you run **parallel frontend/backend development** and catch UX issues before they're expensive to fix.

---

## Storybook: Required for Every Screen

Rules:

- Every view a user opens must have a paired story file, and each story is one state of it. A shared primitive (Button, Badge) needs its own stories only if you publish it as a library: see [Stories Show States, Not Components](../storybook-states).
- Stories must cover the key states: default, loading, empty, error, edge cases
- Stories should use DI handlers (fake actions).
- For data-driven components, use MSW (required) to mock API responses.

Storybook is your:

- gallery of screen states
- regression surface
- living documentation
- **stakeholder demo environment**

### Example: Basic Story Structure

```tsx
// UserCard.stories.tsx
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { UserCard } from './UserCard';

const meta: Meta<typeof UserCard> = {
  title: 'Components/UserCard',
  component: UserCard,
  args: {
    deps: {
      nav: { push: fn() },
      toast: { success: fn(), error: fn() },
      track: fn(),
    },
    handlers: {
      onDelete: fn(),
    },
  },
  argTypes: {
    deps: { table: { disable: true } },
    handlers: { table: { disable: true } },
  },
};

export default meta;
type Story = StoryObj<typeof UserCard>;

export const Default: Story = {
  args: {
    user: {
      id: '1',
      name: 'Alice Johnson',
      email: 'alice@example.com',
      avatar: 'https://i.pravatar.cc/150?u=alice',
    },
  },
};

export const LongName: Story = {
  args: {
    user: {
      id: '2',
      name: 'Alexandria Bartholomew Constantine III',
      email: 'alexandria.bartholomew.constantine.iii@verylongemaildomain.com',
    },
  },
};

export const NoAvatar: Story = {
  args: {
    user: {
      id: '3',
      name: 'Bob Smith',
      email: 'bob@example.com',
    },
  },
};
```

### Example: Story with MSW for Data Fetching

For framework-agnostic Storybook stories, create a portable container that accepts props instead of reading from router params:

```tsx
// UserProfileByIdContainer.tsx -portable container (no useParams)
'use client';

import { createNavigationAdapter } from '@/adapters/navigation';
import { useUserQuery } from '@/queries/useUserQuery';
import { useDeleteUserMutation } from '@/queries/useDeleteUserMutation';
import { UserProfileView } from './UserProfileView';

// Portable container: accepts userId and handlers as props (works in Storybook, tests, any framework)
export function UserProfileByIdContainer({
  userId,
  handlers,
}: {
  userId: string;
  handlers: { onEdit: () => void; onDelete: () => void };
}) {
  const { data: user, isLoading, error } = useUserQuery(userId);

  if (isLoading) return <UserProfileSkeleton />;
  if (error) return <ErrorState error={error} />;
  if (!user) return <EmptyState title="User not found" />;

  return <UserProfileView user={user} handlers={handlers} />;
}

// Framework boundary container (app/users/[id]/UserProfileContainer.tsx)
// This lives in app/ and uses framework-specific hooks
'use client';

import { useParams, useRouter } from 'next/navigation';
import { createNavigationAdapter } from '@/adapters/navigation';
import { useDeleteUserMutation } from '@/queries/useDeleteUserMutation';
import { UserProfileByIdContainer } from './UserProfileByIdContainer';

export function UserProfileContainer() {
  const { id } = useParams<{ id: string }>();
  const nav = createNavigationAdapter(useRouter());
  const deleteUserMutation = useDeleteUserMutation();

  const handlers = {
    onEdit: () => nav.push(`/users/${id}/edit`),
    onDelete: () => deleteUserMutation.mutate(id),
  };

  return <UserProfileByIdContainer userId={id} handlers={handlers} />;
}
```

```tsx
// UserProfile.stories.tsx -framework-agnostic (no router addons needed)
import React from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { http, HttpResponse } from 'msw/http';
import { delay } from 'msw/utils/delay';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UserProfileByIdContainer } from './UserProfileByIdContainer';

const mockUser = {
  id: '123',
  name: 'Alice Johnson',
  email: 'alice@example.com',
  role: 'admin',
};

const meta: Meta<typeof UserProfileByIdContainer> = {
  title: 'Features/UserProfile',
  component: UserProfileByIdContainer,
  decorators: [
    (Story) => {
      // Memoize QueryClient to prevent cache reset on rerender
      const [queryClient] = React.useState(
        () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
      );
      return (
        <QueryClientProvider client={queryClient}>
          {Story()}
        </QueryClientProvider>
      );
    },
  ],
};

export default meta;
type Story = StoryObj<typeof UserProfileByIdContainer>;

export const Default: Story = {
  args: {
    userId: '123',
    handlers: { onEdit: fn(), onDelete: fn() },
  },
  argTypes: {
    handlers: { table: { disable: true } },
  },
  parameters: {
    msw: [
      http.get('/api/users/:id', () => {
        return HttpResponse.json(mockUser);
      }),
    ],
  },
};

export const Loading: Story = {
  args: {
    userId: '123',
    handlers: { onEdit: fn(), onDelete: fn() },
  },
  argTypes: {
    handlers: { table: { disable: true } },
  },
  parameters: {
    msw: [
      http.get('/api/users/:id', async () => {
        await delay('infinite');
        return HttpResponse.json(mockUser);
      }),
    ],
  },
};

export const Error: Story = {
  args: {
    userId: '123',
    handlers: { onEdit: fn(), onDelete: fn() },
  },
  argTypes: {
    handlers: { table: { disable: true } },
  },
  parameters: {
    msw: [
      http.get('/api/users/:id', () => {
        return HttpResponse.json(
          { error: 'User not found' },
          { status: 404 }
        );
      }),
    ],
  },
};

export const SlowResponse: Story = {
  args: {
    userId: '123',
    handlers: { onEdit: fn(), onDelete: fn() },
  },
  argTypes: {
    handlers: { table: { disable: true } },
  },
  parameters: {
    msw: [
      http.get('/api/users/:id', async () => {
        await delay(2000);
        return HttpResponse.json(mockUser);
      }),
    ],
  },
};
```

### Stories Show States; Tests Own Claims

A story shows a state someone would open. A test makes a claim about it. Keep them in separate files, and keep the data both need in a test-data module so neither imports the other:

```
LoginForm.tsx
LoginForm.test-data.ts   // the data both files use
LoginForm.stories.tsx   // what a person can see
LoginForm.test.tsx      // what a person can do, in Vitest browser mode
```

A `play` function may drive the UI into a state worth showing, such as a filled form or a visible validation error. It never asserts:

```tsx
// LoginForm.stories.tsx
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { validUser } from './LoginForm.test-data';
import { LoginForm } from './LoginForm';

const meta: Meta<typeof LoginForm> = {
  title: 'Forms/LoginForm',
  component: LoginForm,
  args: { onSubmit: fn() },
};

export default meta;
type Story = StoryObj<typeof LoginForm>;

export const Default: Story = {};

export const Filled: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByLabelText(/email/i), validUser.email);
    await userEvent.type(canvas.getByLabelText(/password/i), validUser.password);
  },
};

export const ValidationErrors: Story = {
  play: ({ canvasElement }) =>
    userEvent.click(within(canvasElement).getByRole('button', { name: /sign in/i })),
};
```

The behaviour lives in a Vitest browser-mode test that renders the component directly:

```tsx
// LoginForm.test.tsx
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { validUser } from './LoginForm.test-data';
import { LoginForm } from './LoginForm';

test('submits the email and password', async () => {
  const onSubmit = vi.fn();
  await render(<LoginForm onSubmit={onSubmit} />);

  await page.getByLabelText(/email/i).fill(validUser.email);
  await page.getByLabelText(/password/i).fill(validUser.password);
  await page.getByRole('button', { name: /sign in/i }).click();

  expect(onSubmit).toHaveBeenCalledWith(validUser);
});

test('an empty submit names both missing fields', async () => {
  await render(<LoginForm onSubmit={vi.fn()} />);

  await page.getByRole('button', { name: /sign in/i }).click();

  await expect.element(page.getByText(/email is required/i)).toBeVisible();
  await expect.element(page.getByText(/password is required/i)).toBeVisible();
});
```

Two rules keep the split honest:

- **The number of stories does not grow with the number of tests.** If the sidebar starts listing behaviours ("Search ignores whitespace", "Delete prevents duplicate submissions"), those are tests posing as stories.
- **A test never imports its stories.** It renders the component and takes every step itself, so it reads top to bottom in one file. Share providers and MSW handlers as modules the story and the test both import. [Testing Levels](../../testing-levels#level-3-component-tests-own-a-surface) lists what each file holds.

Stories still earn their keep without assertions. The Storybook Vitest addon renders every story in CI, so a story that throws fails the build, and accessibility and visual checks run on the same stories.

---

## Related Pages

- [Stories Show States, Not Components](../storybook-states) for why this beats a component catalogue.
- [Testing and MSW](../testing) for the deterministic responses stories rely on.
- [Components and Responsibilities](../components) for the injected handlers that make stories cheap.
