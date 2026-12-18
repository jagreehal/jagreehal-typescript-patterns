---
title: "Stories Show States, Not Components"
description: "Why stories belong to real screens, take args only, hold no assertions, and all render in CI."
sidebar:
  order: 9.5
---

*Use this page when you are deciding what your Storybook is for, or making the case for it to a team that has a component catalogue.*

Part of the [React Architecture](../) guide, which is framework-agnostic: Next.js, TanStack Start, Astro, Remix, Vite SPA.

---

Most Storybooks I open are catalogues. There is a Button page, a Badge page and a DataTable page, each with a controls panel and a few hand-built demos. They look thorough, and they tell me very little about whether the product works.

I use Storybook for something else: a gallery of the states my real screens can be in, where every state renders in CI. This page is the case for that, using the Members tab of a team-admin app as the example.

## The catalogue story

A typical catalogue story looks like this:

```tsx
// stories/DataTable.stories.tsx
export const WithSelection: Story = {
  render: () => {
    const [selected, setSelected] = useState<string[]>([]);
    return (
      <div className="w-[800px]">
        <DataTable
          columns={[{ key: 'name', header: 'Name' }, { key: 'role', header: 'Role' }]}
          rows={[{ id: '1', name: 'Jane Doe', role: 'Admin' }, { id: '2', name: 'John Smith', role: 'Member' }]}
          selected={selected}
          onSelect={setSelected}
        />
      </div>
    );
  },
};
```

Three things are wrong with it.

- **It is a second implementation.** The `useState`, the wrapper div and the columns exist only in the story. The real screen wires the table differently, so the story can look fine while the screen is broken.
- **The data is polite.** Jane Doe and John Smith never overflow a column. Real names, ids and empty fields do.
- **Nothing checks it.** The story is built and published. If it throws on render, someone finds out when they next open it.

## A story is one state of a real screen

I write stories for the screen a user opens, and each story is a set of args:

```tsx
// members/Members.stories.tsx
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { Members, type MembersProps } from './Members';
import { answerFrom, oneOfEachStatus, sixtyMembers, worstCase, tenThousandMembers } from './Members.test-data';

const meta = {
  title: 'Admin/Members',
  component: Members,
  args: {
    locale: 'en-GB',
    initialRows: oneOfEachStatus,
    inviteMembers: fn(answerFrom(oneOfEachStatus)),
  },
} satisfies Meta<typeof Members>;

export default meta;
type Story = StoryObj<typeof meta>;

/** One member of each status. */
export const OneOfEachStatus: Story = {};

/** No members yet: only Invite is on. */
export const NoMembers: Story = { args: { initialRows: [] } };

/** Enough to page. */
export const Paged: Story = { args: { initialRows: sixtyMembers } };

/** Long names, unspaced emails, missing details. */
export const WorstCase: Story = { args: { initialRows: worstCase } };

/** The most one workspace can hold. */
export const TenThousandMembers: Story = { args: { initialRows: tenThousandMembers } };
```

There is no `render` and no wrapper. The story renders the component the app renders, so when the story looks right the screen looks right.

This only works if the component takes its data and its server calls as props. `inviteMembers` is the function the real page passes in as a server action; the story passes a fake. That is the same `fn(args, deps)` idea as everywhere else, and it is why these stories need no network mocking. A container that fetches its own data is the exception: its stories use [MSW](../testing).

## The data is chosen to break the layout

The fixtures live in one file beside the component, and each one is there for a reason:

```ts
// members/Members.test-data.ts
export const worstCase: MemberRow[] = [
  {
    id: 'CONTRACTORS-2019-Q4-EXTERNAL-AGENCY-NORTHWIND-DESIGN-0001284',
    name: 'Maria del Carmen Fernández de la Peña Rodríguez-Echeverría',
    email: 'maria.fernandez.de.la.pena@a-very-long-subsidiary-name.example.com',
    status: 'INVITED',
  },
  { id: 'x', name: 'Ó', status: 'SUSPENDED' },
  { id: '"Team 42", Søren Ø', name: '=HYPERLINK("x") 吴亦凡', status: 'ACTIVE' },
  { id: '01947539-4f5e-755f-b524-06e23ee53be2', status: 'NO_SEAT' },
];

/** Answers an invite as the server would: unknown emails come back as not found. */
export const answerFrom =
  (rows: MemberRow[]) =>
  async ({ emails }: { emails: string[] }): Promise<MemberRow[]> =>
    emails.map(
      (email) => rows.find((row) => row.email === email) ?? { id: email, email, status: 'NOT_FOUND' }
    );
```

A sixty-character id with no spaces, a one-letter name, a name that is a spreadsheet formula, a row with almost nothing in it. The happy path never shows a table bug. `WorstCase` is where a column overflows or a cell comes out blank. `TenThousandMembers` is the limit the API allows, so the story shows whether the count needs separators and whether paging holds up.

## `play` reaches a state and stops

Some states need clicks to reach. A `play` function does the clicking and nothing else:

```tsx
/** Opens the invite dialog and submits. The dialog renders in a portal, outside the canvas. */
const invite = async (canvasElement: HTMLElement, emails: string) => {
  const page = within(document.body);
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Invite members' }));
  const dialog = within(await page.findByRole('dialog', { name: 'Invite members' }));
  await userEvent.type(dialog.getByLabelText(/Email addresses/), emails);
  await userEvent.click(dialog.getByRole('button', { name: 'Invite' }));
};

/** One email the workspace knows, one it has never seen. */
export const InviteResult: Story = {
  play: ({ canvasElement }) => invite(canvasElement, `${oneOfEachStatus[2].email}{enter}nobody@example.com`),
};

/** An invite waiting for its answer. */
export const Inviting: Story = {
  args: { inviteMembers: fn<MembersProps['inviteMembers']>(() => new Promise(() => {})) },
  play: ({ canvasElement }) => invite(canvasElement, 'a@example.com'),
};
```

A promise that never resolves holds the loading state open for as long as a designer wants to look at it.

There is no `expect` in this file. Once stories assert, the sidebar fills up with entries like "Invite trims whitespace" that nobody would ever open to look at. Those are tests, and they belong in a test file.

## Tests own the claims

```tsx
// members/Members.test.tsx
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { Members } from './Members';
import { answerFrom, oneOfEachStatus } from './Members.test-data';

test('an unknown email is listed as not found', async () => {
  await render(
    <Members locale="en-GB" initialRows={oneOfEachStatus} inviteMembers={vi.fn(answerFrom(oneOfEachStatus))} />
  );

  await page.getByRole('button', { name: 'Invite members' }).click();
  await page.getByLabelText(/Email addresses/).fill('nobody@example.com');
  await page.getByRole('button', { name: 'Invite' }).click();

  await expect.element(page.getByRole('row', { name: /nobody@example.com.*Not found/ })).toBeVisible();
});
```

The test renders the component itself and takes every step itself. It never imports the stories, so it reads top to bottom in one file and does not depend on Storybook's setup. The story and the test share only the data.

## Every story renders in CI

The Storybook Vitest addon turns each story into a test that renders it in a real browser:

```json
{ "test:storybook": "vitest run --config vitest.storybook.config.ts" }
```

Run that on every pull request. A change that makes `NoMembers` throw now fails the build, and I wrote no test for it. This is what makes a story cheap to add and safe to trust: each one is a smoke test for a state I care about.

## What you get

- **Stories stay small.** A state is a few lines of args, so a whole screen fits in one short file. A catalogue story carries its own markup and state, and grows with every demo.
- **Stories cannot drift from the app.** They render the app's component with the app's props.
- **Review gets faster.** A designer or product owner opens `WorstCase` and `NoMembers` and sees the answer, without a seeded database or a login.
- **Broken states fail the build.**

## When the catalogue is right

If you publish a component library, the people using it need the catalogue: every variant of Button, the props table, the theme switcher. Keep it. The mistake is stopping there, and treating the catalogue as coverage for the screens built from those components. The screens are where the empty list, the long name and the pending request live, and they deserve stories of their own.

---

## Related Pages

- [Storybook-First Development](../storybook) for the rules and the story-first workflow.
- [Testing Levels](../../testing-levels#level-3-component-tests-own-a-surface) for what each file beside a component holds.
- [Components and Responsibilities](../components) for the injected handlers that make args-only stories possible.
