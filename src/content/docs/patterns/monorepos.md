---
title: Monorepo Patterns
description: Structure TypeScript monorepos for debuggability, shared configuration, and granular package exports without premature abstraction.
---

*Previously: [Enforcing Patterns with Oxlint](..//lint). Oxlint enforces patterns within a package. But how do you enforce them across multiple packages?*

---

The pitch is shared code, one repo, fast iteration. Most monorepo setups fail at debugging your own code.

## The Problem

It's Tuesday afternoon. You're debugging a failure in your web app. You step into the SDK code and land in minified JavaScript: no sourcemaps, no line numbers, `t.e(r).then(n=>n.o)`.

You check the import: it points to `dist/index.js`. You wanted to debug the TypeScript. Now you're grepping through `node_modules` trying to find the original source.

Or worse: your SDK has a bug, you fix it, but you forgot to rebuild. The app still reads stale output. You spend an hour debugging code that doesn't match what you're reading.

Most setups fail in two predictable ways:

- **You can't debug source**: you step into compiled or minified output
- **You can't trust iteration**: the app runs stale build artifacts you forgot to rebuild

The patterns below solve those two failures first, then layer on consistency and scale.

### Recommended Layout

The structure we're targeting:

```
monorepo/
├── apps/
│   └── web/                  # Next.js, Vite, etc.
├── packages/
│   ├── sdk/                  # Core business logic
│   ├── config/        # (optional) Shared lint, TS configs etc
├── turbo.json
├── pnpm-workspace.yaml
├── tsconfig.json             # Base config
└── oxlint.config.ts          # Base rules
```

Name the shared package for what it is. "SDK" suggests a client for a remote API: something that makes HTTP calls on your behalf. If the package holds the rules and stores that every app calls in-process, `core` says that. The [worked example](https://github.com/jagreehal/production-api-design-patterns) calls it `@catalogue/core`, and its API, CLI and web app are thin callers of it. The examples below use `@myorg/sdk` for a package that really is a client: one that wraps calls to a remote API.

### Anti-Patterns to Avoid

| Anti-Pattern | Why It Hurts |
|--------------|--------------|
| Apps importing from `dist/` | Can't debug source; stale builds go unnoticed |
| Self-imports via package name (inside the package) | Couples build to path-alias tooling |
| Barrel files (`export * from`) | Bloated bundles, circular deps, refactor friction |
| Premature shared packages | Coordination overhead kills velocity |
| "One config to rule them all" | Runtime-specific rules don't belong in root |

---

## TS Paths: Debug Source, Not Dist

For internal monorepo development, we prefer importing source directly for the fastest iteration. If you publish packages externally, sourcemaps are the non-negotiable fallback (see "When TS Paths Aren't Enough" below).

> **Assumption**: This assumes your app consumes the SDK via workspace linking (pnpm/yarn/npm workspaces), not via an installed npm tarball.
> TS paths won't help consumers debug your published output. Sourcemaps cover that case.

Point TypeScript paths at source files instead of compiled output.

```mermaid
graph LR
    subgraph Default["Default: Import from dist/"]
        A1[apps/web] -->|import| B1["dist/index.js"]
        B1 --> C1["Debugger shows<br/>compiled JS"]
    end

    subgraph Better["TS Paths: Import from src/"]
        A2[apps/web] -->|tsconfig paths| B2["src/index.ts"]
        B2 --> C2["Debugger shows<br/>TypeScript"]
    end

    style Default fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style Better fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style C1 fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a
    style C2 fill:#334155,stroke:#0f172a,stroke-width:2px,color:#fff
```

In your consuming app's `tsconfig.json`:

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

> **TypeScript 7:** `baseUrl` is gone. Path values resolve relative to the config file that defines them, so keep explicit prefixes like `./src/*` and `../../packages/...`, not bare `src/*` that once depended on `baseUrl`.

Now when you import from `@myorg/sdk/queries`, TypeScript resolves it to the source file. Your debugger steps through TypeScript. Hot reload catches changes.

> **Bundler configuration required.** TS paths are a type-checker feature; your bundler (or Node) still needs its own resolver to load the same files. They must agree. Your bundler needs to know about workspace packages too:
> - **Next.js**: Add `transpilePackages: ['@myorg/sdk']` in `next.config.js`
> - **Vite**: Enable `resolve.tsconfigPaths: true` (opt-in; default `false` because of a small resolution cost)
> - **Webpack**: Use `tsconfig-paths-webpack-plugin`

```typescript
// vite.config.ts
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
});
```

Vite’s path resolution respects each `tsconfig.json`’s `files` and `include` rules. CSS and SCSS imports can work when those extensions are explicitly included; Less is not supported.
### The Tradeoff

Avoid **self-imports** inside a package (e.g. `@myorg/sdk/logger` from within `packages/sdk`). They couple your build to path-alias tooling and often fail outside TypeScript.

- Inside the SDK, prefer relative imports (`../logger`)
- In consuming apps, path aliases are fine (as long as the bundler mirrors them per the note above)

### When TS Paths Aren't Enough

TS paths solve the staleness problem (always importing fresh source) but don't solve debuggability if you're consuming *published* packages. For that, you need sourcemaps. If your SDK is published to npm rather than consumed via workspace links:

- Set `sourcemap: true` in your build config (tsup, tsc, esbuild, etc.)
- Publish `.map` files alongside your JS output
- Include `sourcesContent: true` (default in most tools) or ship your `src/` folder
- Ensure consumers' bundlers preserve sourcemaps (not stripped in production builds)

> Some production builds strip or hide sourcemaps by default. Verify the deployed artifact still serves them if you rely on runtime debugging.

### Choose Your Debugging Mode

| Context | Strategy | Key Config |
|---------|----------|------------|
| **Workspace dev** | TS paths → import source directly | `paths` + `transpilePackages` |
| **CI / build** | Build packages first, consume `dist/` | `tsconfig.prod.json` without workspace paths |
| **Published packages** | Sourcemaps in npm tarball | `sourcemap: true` + ship `.map` files |

Start with workspace dev. Add the others when your setup demands it.

For CI/production builds, create a separate tsconfig that removes workspace paths:

```json
// apps/web/tsconfig.prod.json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "paths": {
      "@/*": ["./src/*"]
      // @myorg/sdk/* paths removed - forces build to use dist/
    }
  }
}
```

> **Enforce in CI**: Use `pnpm --filter @myorg/web build --project tsconfig.prod.json` (or set `TSCONFIG=tsconfig.prod.json` in your CI environment) to ensure production builds always consume `dist/`.

### VS Code Debugging

If you use VS Code, this launch config works. The principle applies to any editor: run the package with a package-scoped `cwd`, and ensure sourcemaps resolve to workspace files.

```json
// .vscode/launch.json
{
  "version": "0.2.0",
  "resolveSourceMapLocations": ["${workspaceFolder}/**", "!**/node_modules/**"],
  "configurations": [
    {
      "name": "web",
      "type": "node",
      "request": "launch",
      "runtimeExecutable": "pnpm",
      "runtimeArgs": ["--filter", "@myorg/web", "run", "dev"],
      "cwd": "${workspaceFolder}/apps/web/",
      "skipFiles": ["<node_internals>/**"]
    },
    {
      "name": "api",
      "type": "node",
      "request": "launch",
      "runtimeExecutable": "pnpm",
      "runtimeArgs": ["--filter", "@myorg/api", "run", "dev"],
      "cwd": "${workspaceFolder}/apps/api/",
      "skipFiles": ["<node_internals>/**"],
      "envFile": "${workspaceFolder}/apps/api/.env"
    }
  ]
}
```

The key settings:

- **`resolveSourceMapLocations`**: Tell VS Code to resolve sourcemaps from workspace packages, not node_modules
- **`runtimeExecutable: "pnpm"`**: Use pnpm's `--filter` to run specific packages
- **`cwd`**: Set working directory to the package root
- **`skipFiles`**: Skip Node internals for cleaner stack traces

Now F5 launches the app and breakpoints in SDK source files work.

### "Won't This Slow Down Type-Checking?"

If TypeScript is resolving into raw source files across packages, won't builds crawl?

Usually not, and TypeScript 7 shrinks the concern further. The native compiler is roughly an order of magnitude faster, and `tsc --build` can parallelize project-reference builds with `--builders`. Incremental compilation (`tsBuildInfoFile`) still helps. The bottleneck in most monorepos remains I/O and dependency resolution, not type-checking source files.

If you *do* hit slowdowns with 10+ packages, consider:

- **Project references**: Let each package emit `.d.ts` files and reference those instead of raw source; tune `--builders` for parallel builds
- **Turborepo caching**: Avoid re-checking unchanged packages entirely

Start with the simple approach and optimize when profiling shows a real problem.

---

## Shared Config: Extend and Override

Every package needs TypeScript and lint config. Don't copy-paste. Create base configs at the root that packages extend. Oxlint ships no formatting rules, so there is no conflict with Prettier (or oxfmt) to manage.

```mermaid
graph TD
    A["Root tsconfig.json<br/>strictNullChecks, moduleResolution"] --> B["packages/sdk/tsconfig.json<br/>extends root<br/>adds: outDir, rootDir"]
    A --> C["apps/web/tsconfig.json<br/>extends root<br/>adds: paths, jsx"]

    D["Root oxlint.config.ts<br/>Base rules"] --> E["packages/sdk/oxlint.config.ts<br/>extends root<br/>adds: no-export-all"]
    D --> F["apps/web/oxlint.config.ts<br/>extends root<br/>adds: react, jsx-a11y"]

    style A fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style D fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style B fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style C fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style E fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style F fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
```

**Share defaults, not every rule.** Each package should add the minimum extra rules needed for its runtime (Node vs browser vs React). Avoid the "one config to rule them all" trap.

### TypeScript: Extend with `extends`

```json
// Root tsconfig.json (base config - type-checking only)
{
  "compilerOptions": {
    "strict": true,
    "strictNullChecks": true,
    "forceConsistentCasingInFileNames": true,
    "module": "ESNext",
    "moduleResolution": "bundler",
    "esModuleInterop": true,
    "resolveJsonModule": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "exclude": ["node_modules", "dist", "**/node_modules"]
}
```

The root config sets `noEmit: true` for type-checking only, not building. Each package overrides this when it needs to emit.

> **Node packages:** For code that runs directly in Node (APIs, CLIs, workers), use `module` / `moduleResolution: "nodenext"` instead of `ESNext` / `bundler`. Keep `bundler` for apps and packages that go through Vite, Next.js, or similar. TypeScript 7 rejects `moduleResolution: "node"`, so a package still on it must move to one of these two.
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

The SDK inherits all base settings, enables emitting, and adds build-specific options.

### Oxlint: Extend and Override

Oxlint finds the nearest `oxlint.config.ts` (or `.oxlintrc.json`) for each file, so a package config applies to that package and `extends` pulls in the root. Define base rules at the root:

```ts
// Root oxlint.config.ts
import { defineConfig } from 'oxlint';

export default defineConfig({
  ignorePatterns: ['**/dist/**'],
  plugins: ['typescript', 'unicorn', 'import'],
  categories: { correctness: 'error', suspicious: 'error' },
});
```

Packages extend the root, then add their own rules. Oxlint has no `no-restricted-syntax`, so banning `export *` takes a ten-line rule of your own, which is also the smallest useful example of writing one:

```ts
// tools/oxlint/no-export-all.ts
import { definePlugin } from '@oxlint/plugins';

export default definePlugin({
  meta: { name: 'local' },
  rules: {
    'no-export-all': {
      create(context) {
        return {
          ExportAllDeclaration(node) {
            context.report({ node, message: 'Barrel exports (export * from) are not allowed.' });
          },
        };
      },
    },
  },
});
```

```ts
// packages/sdk/oxlint.config.ts
import baseConfig from '../../oxlint.config.ts';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [baseConfig],
  jsPlugins: [{ name: 'local', specifier: '../../tools/oxlint/no-export-all.ts' }],
  rules: {
    // Package-specific: ban barrel exports
    'local/no-export-all': 'error',
  },
});
```

The pattern: **extend → add**. See [Enforcing Patterns with Oxlint](..//lint) for complete configs.

---

## Package Extraction: When to Share

The same principle from [Composition Patterns](..//composition) applies to packages: **don't extract until you have three proven uses and a stable interface.**

Premature shared packages create coordination overhead: versioning, ownership ambiguity, and deprecation debt. Duplicating code costs less than that coordination.

---

## Granular Exports: Avoid Barrel Files

Barrel files look helpful and cause pain at scale.

> The advice holds whether you publish to npm or consume via workspace links. For internal packages, it's about API discipline and bundle hygiene. For published packages, it's also about stable import paths.

A **barrel file** is an `index.ts` that re-exports everything from other modules using `export * from`. It looks convenient:

```typescript
// packages/sdk/src/index.ts - DON'T DO THIS
export * from './db';
export * from './logger';
export * from './queries';
export * from './orders';
// ... 30 more exports
```

The web app imports one function: `import { formatOrder } from '@myorg/sdk'`. In theory, tree-shaking should remove the rest. In practice, barrels cause problems beyond bundle size:

- **API hygiene**: Barrels blur module boundaries and encourage importing from a single huge surface
- **Accidental side-effects**: Re-exporting modules that execute code on import defeats tree-shaking
- **CJS interop**: Tree-shaking often fails when CommonJS enters the dependency graph
- **Circular dependencies**: Barrels make it easy to create import cycles that cause runtime errors or undefined values
- **Refactoring friction**: Moving code means updating the barrel, which breaks every consumer's imports

A tiny import can balloon into a much larger bundle. Worse, your codebase gets hard to refactor and debug.

### Explicit Entry Points with tsup

Instead of one barrel file, create explicit entry points for each module:

```typescript
// packages/sdk/tsup.config.ts
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    // Each module gets its own entry point
    db: 'src/db/index.ts',
    customers: 'src/customers/index.ts',
    queries: 'src/queries/index.ts',
    logger: 'src/logger/index.ts',
  },
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
});
```

### Package.json Exports Field

Map each entry point in package.json:

```json
// packages/sdk/package.json
{
  "name": "@myorg/sdk",
  "type": "module",
  "sideEffects": false,
  "exports": {
    "./db": {
      "import": "./dist/db.js",
      "types": "./dist/db.d.ts"
    },
    "./customers": {
      "import": "./dist/customers.js",
      "types": "./dist/customers.d.ts"
    },
    "./queries": {
      "import": "./dist/queries.js",
      "types": "./dist/queries.d.ts"
    },
    "./logger": {
      "import": "./dist/logger.js",
      "types": "./dist/logger.d.ts"
    }
  }
}
```

Notice there's no root `"."` export. The omission is deliberate: consumers *must* import from `@myorg/sdk/logger`, not `@myorg/sdk`. If you prefer discoverability, you can add a `"."` export as a type-only or thin entry point, but avoid `export * from` barrels.

The `sideEffects: false` tells bundlers they can tree-shake unused exports. Only set this if your modules are side-effect free on import (no top-level code that runs on import).

### Consumer Usage

Now imports are explicit:

```typescript
// apps/web/src/orders.ts

// Specific imports - only bundles what you use
import { getOrder } from '@myorg/sdk/queries';
import { createLogger } from '@myorg/sdk/logger';

// NOT this - would bundle everything (if it even existed)
// import { getOrder, createLogger } from '@myorg/sdk';
```

### When Barrel Files Are Fine

Barrel files still work when:

- **Small, cohesive modules**: A `utils/` folder with 3-4 pure functions that always travel together
- **Type-only exports**: Re-exporting types has no runtime cost
- **Internal boundaries**: A barrel inside a package (not at the package root) to organize submodules

Barrel files become problematic when they sit at package boundaries and re-export *everything*. A single `index.ts` that exports 40 functions from 15 modules is the anti-pattern. A focused re-export of related utilities is fine.

> **Enforcement**: The Oxlint config shown earlier bans `export *` with a local `no-export-all` rule. See [Enforcing Patterns with Oxlint](..//lint) for the rest of the rules.

---

## Build Orchestration

Use pnpm workspaces for package linking and Turborepo for build orchestration.

### pnpm Workspaces

```yaml
# pnpm-workspace.yaml
packages:
  - 'packages/*'
  - 'apps/*'
```

### Approve Install Scripts in the Repo

pnpm does not run a dependency's install script until you approve it, and pnpm 12 refuses to install at all while one is unapproved. Record each decision in `pnpm-workspace.yaml` under `allowBuilds`, `true` or `false`, with a comment saying why:

```yaml
# pnpm-workspace.yaml
allowBuilds:
  # Postinstall is a version notice.
  protobufjs: false
  # The binary comes from its platform package (@esbuild/<os>-<arch>); the postinstall only checks it.
  esbuild: false
```

An approval that lives only on your machine is not in the repo. The install works for you, then fails in CI and in `docker build`, which start from a fresh checkout. Each script you allow runs code from the registry on every install, so say no unless the package needs it to work.

### Turborepo Task Dependencies

```json
// turbo.json
{
  "$schema": "https://turborepo.com/schema.json",
  "tasks": {
    "build": {
      "dependsOn": ["^build"],
      "outputs": ["dist/**", ".output/**"]
    },
    "typecheck": { "dependsOn": ["^build"] },
    "test": { "dependsOn": ["^build"] },
    "dev": { "dependsOn": ["^build"], "cache": false, "persistent": true }
  }
}
```

`dependsOn: ["^build"]` means "build my dependencies first." When you run `turbo build` in the web app, Turborepo builds the SDK first, with no manual coordination.

This is the worked example's `turbo.json`. Its core package's `exports` point at `dist/`, so anything that reads the core's types needs `dist/` to exist. Typecheck and tests depend on `^build`, not on nothing. Type-aware lint has the same need. If lint runs outside Turborepo (one `oxlint` at the root), Turborepo cannot order it, so the script builds first:

```json
// package.json (root)
"check": "oxfmt --check && turbo run build --filter=@catalogue/core && oxlint && turbo run typecheck test"
```

Without that build step, lint passes on your machine, where `dist/` is left over from last week, and fails in CI, where it is not. See [CI Gates](../ci-gates#ci-starts-from-nothing).

> **Note**: Each package must define matching scripts (`build`, `lint`, `test`) in its `package.json` for Turborepo to orchestrate them. Each package's build script defines its own outputs; Turborepo caches per-package. The `outputs` array lists all possible outputs across packages: `dist/**` for SDK packages, `.next/**` for Next.js apps, `.output/**` for TanStack Start, etc.

### Shipping One App

An image for one app should not carry the whole workspace. `pnpm deploy` copies one package, with only its production dependencies, workspace packages included, into a folder. A multi-stage Dockerfile copies that folder and nothing else:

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

`--filter @catalogue/api...` installs the API and the workspace packages it depends on, not the other apps. The core is built because its `exports` point at `dist/`. `--legacy` keeps pnpm's older deploy mode, which does not need injected workspace packages. The final image has no compiler, no dev dependencies and no other apps, and runs as the `node` user.

`COPY . .` sends whatever the build context holds, so `.dockerignore` decides what that is. Keep out `node_modules`, `dist`, `.turbo`, `.git`, every `.env`, and the apps and services this image does not run. [Running in production](https://jagreehal.github.io/production-api-design-patterns/operations/running-in-production/) walks through the example's image.

---

## The Rules

1. **Use TS paths for source debugging.** Point consuming apps to `src/`, not `dist/`. Avoid TS paths inside packages; prefer relative imports (`../logger`) within a package.

2. **Extend, don't copy.** Root configs for tsconfig, Oxlint, Prettier. Packages extend and add specifics.

3. **Duplicate first, extract later.** Wait for three uses and a stable interface before creating shared packages.

4. **Explicit exports only.** Use tsup entry points. Ban `export *` with a lint rule to keep bundles lean.

5. **Orchestrate with Turborepo.** Let dependency ordering happen automatically with `dependsOn: ["^build"]`. Anything that reads another package's types (typecheck, type-aware lint, tests) depends on `^build` when packages export `dist/`; a task run outside Turborepo builds first.

6. **Approve install scripts in the repo.** List each one under `allowBuilds` with a reason. An approval on your machine does not reach CI or `docker build`.

7. **Ship one app, not the workspace.** `pnpm --filter <app> deploy --prod` into a folder, and copy only that folder into the final image stage.

---

## Quick Reference

| Pattern | Tool | Purpose |
|---------|------|---------|
| Source debugging | TS paths in tsconfig | Step through SDK source, not compiled JS |
| Shared config | extends/imports | Consistent settings, package-specific overrides |
| Granular exports | tsup entry points | Tree-shaking, explicit dependencies |
| No barrel exports | Oxlint custom rule | Prevent `export *` from bloating bundles |
| Build orchestration | Turborepo | Automatic dependency ordering |
| Workspace management | pnpm workspaces | Linked packages, fast installs |

---

## What's Next

We've established patterns for structuring code across packages: debugging, configuration, and exports. But how do we know our code performs under load?

---

*Next: [Performance Testing](..//performance). Prove it works under pressure.*
