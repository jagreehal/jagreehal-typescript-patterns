---
name: ts-oxlint
description: "Use when configuring Oxlint to enforce boundaries, object params, server/client separation and discarded-evidence rules in TypeScript projects, including baselining an existing codebase."
---

## Overview

Enforce architectural patterns through lint rules that fail the build, instead of relying on documentation or code review. Lint rules are deterministic; prompting is probabilistic. Use [Oxlint](https://oxc.rs/docs/guide/usage/linter.html) with `oxlint.config.ts`: one native binary that runs the ESLint, typescript-eslint, `import`, `unicorn`, `react`, `jsx-a11y`, `vitest` and `node` rules without installing them, fast enough to run on every save. `jsPlugins` loads ESLint v9 plugins that need neither type information nor ESLint internals.

```bash
pnpm add -D -E oxlint @oxlint/plugins oxlint-tsgolint   # oxlint-tsgolint runs the type-aware rules (options.typeAware)
```

Or start from the [auto-anti-slop](https://github.com/jagreehal/auto-anti-slop) preset: `pnpm add -D -E auto-anti-slop oxlint@^1.94.0 tsrs@^7.1.0 && pnpm exec auto-anti-slop` writes `oxlint.config.ts`, baselines existing findings in `oxlint-suppressions.json`, and adds the agent lint hook. Extend it by spreading `rules`, `overrides` and `ignorePatterns`; a key you set replaces the preset's. It also fails cyclomatic complexity over 10 and cognitive complexity over 15 (see ts-complexity).

Pin `oxlint` and `@oxlint/plugins` to the same exact version. The package needs `"type": "module"` for Oxlint to load a `.ts` config and plugin.

## Architectural Boundaries

`no-restricted-imports` per layer in `overrides` makes it directional. Domain is pure; dependencies point inward; `api` is the composition root.

```ts
// oxlint.config.ts
import { defineConfig } from 'oxlint';

export default defineConfig({
  overrides: [
    {
      files: ['src/domain/**'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            { group: ['**/infra/**'], message: 'Domain must not import infra. Inject the dependency.' },
            { group: ['**/api/**'], message: 'Domain must not import the api layer.' },
          ],
        }],
      },
    },
    {
      files: ['src/infra/**'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            { group: ['**/api/**'], message: 'Infra must not import the api layer.' },
            { group: ['**/internal/**'], message: "Import the module's index, not its internals." },
          ],
        }],
      },
    },
  ],
});
```

A later override that sets the same rule replaces the earlier one's options for files both match; it does not merge. Keep each layer's full deny list in one override.

## Object Params: Own the Rule

`eslint-plugin-prefer-object-params` bundles ESLint internals, so Oxlint cannot load it. Own the rule; this is the template for any custom rule:

```ts
// tools/oxlint/prefer-object-params.ts
import { definePlugin } from '@oxlint/plugins';

// Two positional parameters is the ceiling: fn(args, deps) and (item, index) pass.
const MAX_POSITIONAL = 2;
const isPositional = (param) =>
  param.type === 'Identifier' ? param.name !== 'this' : param.type === 'AssignmentPattern' && param.left.type === 'Identifier';

export default definePlugin({
  meta: { name: 'local' },
  rules: {
    'prefer-object-params': {
      create(context) {
        const check = (node) => {
          const positional = node.params.filter(isPositional).length;
          if (positional <= MAX_POSITIONAL) return;
          context.report({ node, message: `Prefer a single object parameter over ${positional} positional parameters: fn(args, deps).` });
        };
        return { FunctionDeclaration: check, FunctionExpression: check, ArrowFunctionExpression: check };
      },
    },
  },
});
```

Migrating: the rule does not auto-fix (call sites change too). Start at `'warn'`, fix file by file, then flip to `'error'`.

## Server/Client Separation

`eslint-plugin-no-server-imports` loads as-is in `jsPlugins`; its patterns match absolute paths, so start each with `**/`. Add `import/no-nodejs-modules` (bundled, no install) for client files to block `fs`, `crypto`, etc.

## Complete Config

```ts
import { defineConfig } from 'oxlint';

export default defineConfig({
  plugins: ['typescript', 'import', 'unicorn'],
  options: { typeAware: true },
  ignorePatterns: ['**/dist/**', '**/coverage/**'],
  jsPlugins: [
    { name: 'local', specifier: './tools/oxlint/prefer-object-params.ts' },
    'eslint-plugin-no-server-imports',
  ],
  categories: { correctness: 'error', suspicious: 'error' },
  rules: {
    'local/prefer-object-params': 'error',
    'no-server-imports/no-server-imports': ['error', {
      clientFilePatterns: ['**/src/components/**', '**/src/hooks/**', '**/*.client.{ts,tsx}'],
      serverFilePatterns: ['**/*.server.{ts,tsx}', '**/server/**', '**/api/**'],
    }],
    'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    'typescript/no-explicit-any': 'error',
    'typescript/consistent-type-imports': 'error',
    'typescript/no-floating-promises': 'error',
    'typescript/no-misused-promises': 'error',
    'typescript/no-unnecessary-condition': 'error',
    'import/no-cycle': ['error', { maxDepth: 3 }],
  },
  overrides: [
    { files: ['src/components/**/*.tsx', 'src/hooks/**/*.ts'], rules: { 'import/no-nodejs-modules': 'error' } },
    { files: ['**/*.test.ts', '**/*.spec.ts'], rules: { 'local/prefer-object-params': 'off' } },
  ],
});
```

## Lint for Discarded Evidence

Ban `unknown` past the boundary, chained and unexplained casts, runtime `typeof` on known values and module mocking. Start from the [auto-anti-slop](https://github.com/jagreehal/auto-anti-slop) preset (bundles Dillon Mulroy's anti-slop rules plus Oxlint correctness rules, style off):

```bash
pnpm add -D -E auto-anti-slop oxlint@^1.94.0 tsrs@^7.1.0   # tsrs runs the type-aware rules
pnpm exec auto-anti-slop                                    # writes oxlint.config.ts unless one exists
```

Extend by spreading: a key you set replaces the preset's.

```ts
import autoAntiSlop from 'auto-anti-slop';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...autoAntiSlop,
  ignorePatterns: [...autoAntiSlop.ignorePatterns, '**/dist'],
  rules: { ...autoAntiSlop.rules /* your rules */ },
  overrides: [...autoAntiSlop.overrides /* your layer rules */],
});
```

- **Baseline, not backlog.** On existing code, setup records current findings in `oxlint-suppressions.json`. New findings fail; recorded ones don't; a fixed one fails until `oxlint --prune-suppressions`, so the baseline only shrinks. Commit it.
- **Agents get errors before they stop.** Setup adds a stop hook for Claude Code, Codex and Cursor that lints changed files and hands errors back (see ts-ai-agents).
- **Export types from their owner.** `no-imported-type-inference` reports `ReturnType<typeof load>`, `(typeof ROLES)[number]` or `z.infer<typeof User>` on a value from another file. Export a named type beside the value and import it.
- **Never suppress to pass.** Fix the code; don't `oxlint-disable` a rule, add a cast, or run `oxlint --suppress-all` to hide new findings.

## Rules

1. **Enforce boundaries.** Per-layer `no-restricted-imports` in `overrides`; domain never imports infra or api.
2. **Enforce object params.** `local/prefer-object-params` at `'error'`, off in tests.
3. **Enforce server/client separation.** `no-server-imports` and `import/no-nodejs-modules` for client files.
4. **Fail the build.** All pattern rules must be `'error'`. Warnings get ignored.
5. **Lint for discarded evidence.** Start from a preset and extend it by spreading.
6. **Baseline existing code.** Record today's findings so only new ones fail, and let the baseline only shrink.
