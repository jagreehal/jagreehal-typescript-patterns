---
name: ts-monorepos
description: "Use when structuring TypeScript monorepos with pnpm workspaces, Turborepo, and tsup, or when debugging source across workspace packages."
---

## Overview

Structure TypeScript monorepos so you can debug source directly, share config without copy-paste, and keep bundles lean with explicit exports. The two failures to avoid: stepping into compiled JS instead of source, and running stale build artifacts.

## Layout

```
monorepo/
├── apps/web/
├── packages/sdk/
├── packages/config/          # optional shared configs
├── turbo.json
├── pnpm-workspace.yaml
├── tsconfig.json             # base config
└── oxlint.config.ts          # base rules
```

## TS Paths: Debug Source, Not Dist

Point consuming apps at `src/`, not `dist/`, so the debugger shows TypeScript. TypeScript 7 removed `baseUrl`; keep path values relative to the config file (`./src/*`, `../../packages/...`).

```json
// apps/web/tsconfig.json
{
  "extends": "../../tsconfig.json",
  "compilerOptions": {
    "paths": {
      "@myorg/sdk/*": ["../../packages/sdk/src/*"],
      "@/*": ["./src/*"]
    }
  }
}
```

Your bundler must resolve the same paths:

- **Next.js**: `transpilePackages: ['@myorg/sdk']`
- **Vite**: `resolve: { tsconfigPaths: true }` (opt-in; default `false`)

Root config: `module` / `moduleResolution` of `ESNext` / `bundler` for apps; `nodenext` for Node packages.

Inside a package, use relative imports (`../logger`), not self-referencing path aliases.

For CI/production, use a `tsconfig.prod.json` that removes workspace paths so builds consume `dist/`.

## Shared Config: Extend and Override

Root `tsconfig.json` sets strict defaults with `noEmit: true`. Packages extend and override:

```json
// packages/sdk/tsconfig.json
{
  "extends": "../../tsconfig.json",
  "compilerOptions": {
    "noEmit": false,
    "outDir": "./dist",
    "rootDir": "./src",
    "declaration": true
  },
  "include": ["src/**/*"]
}
```

Oxlint: each package's `oxlint.config.ts` uses `extends` to pull in the root config, then adds package-specific rules.

## Explicit Exports with tsup (No Barrels)

Ban `export * from` at package boundaries. Define explicit entry points:

```ts
// packages/sdk/tsup.config.ts
export default defineConfig({
  entry: {
    db: 'src/db/index.ts',
    customers: 'src/customers/index.ts',
    queries: 'src/queries/index.ts',
    logger: 'src/logger/index.ts',
  },
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
});
```

Map in `package.json` exports field (no root `"."` export):

```json
{
  "exports": {
    "./db": { "import": "./dist/db.js", "types": "./dist/db.d.ts" },
    "./queries": { "import": "./dist/queries.js", "types": "./dist/queries.d.ts" }
  },
  "sideEffects": false
}
```

Consumers import explicitly: `import { getOrder } from '@myorg/sdk/queries'`.

## pnpm Workspaces + Turborepo

```yaml
# pnpm-workspace.yaml
packages:
  - 'packages/*'
  - 'apps/*'
```

```json
// turbo.json
{
  "$schema": "https://turborepo.com/schema.json",
  "tasks": {
    "build": { "dependsOn": ["^build"], "outputs": ["dist/**", ".output/**"] },
    "typecheck": { "dependsOn": ["^build"] },
    "test": { "dependsOn": ["^build"] },
    "dev": { "dependsOn": ["^build"], "cache": false, "persistent": true }
  }
}
```

`"^build"` means "build my dependencies first." When packages' `exports` point at `dist/`, anything that reads their types (typecheck, tests, type-aware lint) depends on `^build`. A task run outside Turborepo (one root `oxlint`) builds first, or it passes locally on stale `dist/` and fails in CI:

```json
"check": "oxfmt --check && turbo run build --filter=@catalogue/core && oxlint && turbo run typecheck test"
```

Before trusting a local green, delete `dist/` and `.turbo` and run the check again.

## Approve Install Scripts in the Repo

pnpm runs no dependency install script until approved (pnpm 12 refuses to install while one is unapproved). Record each decision with a reason:

```yaml
# pnpm-workspace.yaml
allowBuilds:
  # Postinstall is a version notice.
  protobufjs: false
  # The binary comes from @esbuild/<os>-<arch>; the postinstall only checks it.
  esbuild: false
```

An approval only on your machine fails in CI and `docker build`. Each allowed script runs registry code on every install, so default to `false`.

## Shipping One App

`pnpm deploy` copies one package with only its production dependencies (workspace packages included). Copy only that into the final image:

```dockerfile
FROM node:24-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter @catalogue/api... \
  && pnpm --filter @catalogue/core build \
  && pnpm --filter @catalogue/api deploy --prod --legacy /out

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out .
USER node
CMD ["node", "--import", "./src/instrumentation.ts", "src/server.ts"]
```

Keep `node_modules`, `dist`, `.turbo`, `.git`, every `.env` and unrelated apps out via `.dockerignore`.

## Rules

1. **TS paths for source debugging**: apps point to `src/`, not `dist/`. Use relative imports within a package.
2. **Extend, don't copy**: root configs for tsconfig/Oxlint/Prettier; packages extend and add specifics.
3. **Duplicate first, extract later**: wait for 3 proven uses and a stable interface before creating shared packages.
4. **Explicit exports only**: tsup entry points per module. Ban `export *` with a local Oxlint rule (`no-export-all`); Oxlint has no `no-restricted-syntax`.
5. **Orchestrate with Turborepo**: `dependsOn: ["^build"]` for build, typecheck, test and dev when packages export `dist/`; a task run outside Turborepo builds first.
6. **Approve install scripts in the repo**: `allowBuilds` in `pnpm-workspace.yaml`, each with a reason.
7. **Ship one app, not the workspace**: `pnpm --filter <app> deploy --prod` into a folder; copy only that folder into the final stage.
8. **Name the shared package for what it is**: in-process rules and stores are `core`; "SDK" means a client for a remote API.
