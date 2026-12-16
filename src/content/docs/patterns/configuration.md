---
title: Configuration at the Boundary
description: Validate and type configuration at startup. Load secrets from secret managers.
---

*Previously: [Resilience Patterns](..//resilience). We've built a complete architecture. One boundary remains: how your application starts.*

---

Your application needs configuration: database URLs, API keys, feature flags, service endpoints.

Following the [12-Factor App](https://12factor.net/config) methodology, you store configuration in the environment, not in code. That raises three security concerns:

1. **Environment variables are untyped.** They're strings that might be missing or invalid.
2. **Secrets in `process.env` are a security risk.** They can leak through `/proc/self/environ` on Linux, appear in error messages, or be accessible to child processes.
3. **Never use `.env` files in production.** They're plaintext files that can be committed or exposed.

```typescript
const dbUrl = process.env.DATABASE_URL;  // string | undefined
const port = process.env.PORT;          // string | undefined

// What if DATABASE_URL is empty? What if PORT is "not-a-number"?
await connect(dbUrl);  // Might crash
app.listen(Number(port));  // Might be NaN

// Security risk: secrets in process.env can leak
const apiKey = process.env.API_KEY;  // ⚠️ Accessible to child processes, logs, /proc/self/environ
```

It's Monday morning. Your weekend deploy is failing. The error: `Cannot read property 'findUser' of undefined`. You check the database, and it's running. The connection code looks fine. Two hours later, you find it: someone added `DB_URL` to the new deployment config instead of `DATABASE_URL`. TypeScript didn't complain, and the app started, then crashed on the first database call.

You're trusting that `process.env` has the right values. In production, a missing or invalid environment variable crashes your app on startup. Worse, secrets in `process.env` can leak.

**Solution:** Load non-sensitive config from `process.env`. Load secrets from secret managers into memory only.

Where do you validate and type this? And how do you handle secrets?

---

## 12-Factor App Alignment

The [12-Factor App](https://12factor.net/config) methodology states: "Store config in the environment." This means configuration should be external to your code, varying between deployments.

The original 12-factor guidance predates modern security practices. We distinguish between:

- **Non-sensitive config** (PORT, NODE_ENV, per-deployment switches): Safe in `process.env`. Flags you change while the app runs are runtime data; see [Feature Flags](../feature-flags)
- **Secrets** (API keys, database passwords, tokens): Must be loaded into memory from secret managers, never in `process.env`

**Why secrets shouldn't be in `process.env`:**

- Child processes inherit all environment variables
- On Linux, `/proc/self/environ` exposes the environment to any process with read access. This is a common vector for secret exfiltration if an attacker gains limited local access
- Error messages and stack traces may log environment variables
- Debugging tools and process monitors can read environment variables
- Container orchestration tools often expose environment variables in logs or dashboards

Your app has a bug that logs `process.env` during crashes for debugging. It goes to production. A user triggers the bug. Your logs now contain `DATABASE_PASSWORD=super-secret-123`, `STRIPE_API_KEY=sk_live_...`, visible to anyone with log access. Then the security team calls.

**Why memory is safer:** Secrets loaded into your Node.js process's heap memory stay isolated to that process's address space. They're invisible to environment scraping tools, child processes, and `/proc` inspection. The kernel enforces this isolation through OS-level security boundaries.

**Best practice:** Load secrets from secret managers (AWS Secrets Manager, Vault, etc.) into your config object in memory. They never touch `process.env`.

---

## The Wrong Place

The instinct is to validate configuration inside your business functions:

```typescript
async function getUser(args: { userId: string }, deps: GetUserDeps) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required');
  }
  if (!dbUrl.startsWith('postgres://')) {
    throw new Error('Invalid DATABASE_URL');
  }
  
  // Now use dbUrl...
}
```

Now every function that needs configuration has to validate it. You're checking the same environment variables in multiple places. If validation fails, it fails at runtime, deep in your call stack.

Configuration validation belongs at the **boundary**: when your application starts, before any business logic runs.

---

## Configuration at Startup

Validate and type your configuration once, at startup:

```typescript
import { resolve } from 'node-env-resolver';
import { postgres, number, string } from 'node-env-resolver/validators';

const config = resolve({
  PORT: number({ default: 3000 }),
  NODE_ENV: ['development', 'production', 'test'] as const,
  DATABASE_URL: postgres(),
  API_KEY: string(),
});

// TypeScript knows the exact types:
// config.PORT: number
// config.NODE_ENV: 'development' | 'production' | 'test'
// config.DATABASE_URL: string (validated PostgreSQL URL)
// config.API_KEY: string
```

If any required variable is missing or invalid, the app fails fast at startup with a clear error message. Your business functions receive typed, validated configuration.

```mermaid
graph TD
    A[Startup Boundary<br/>resolve validates all env vars<br/>returns typed config<br/>fails fast if invalid] --> B[Composition Root<br/>config becomes part of deps<br/>wired into services] --> C[Business Functions<br/>receive config via deps<br/>trust that values are valid]

    style A fill:#475569,stroke:#0f172a,stroke-width:2px,color:#fff
    style B fill:#64748b,stroke:#0f172a,stroke-width:2px,color:#fff
    style C fill:#94a3b8,stroke:#0f172a,stroke-width:2px,color:#0f172a

    linkStyle 0 stroke:#0f172a,stroke-width:3px
    linkStyle 1 stroke:#0f172a,stroke-width:3px
```

Validated config flows through your [Composition Root](..//functions#where-does-this-live), where it becomes part of `deps`:

```typescript
// main.ts (Composition Root)
const config = resolve({ /* ... */ });

const deps = {
  db: createDb(config.DATABASE_URL),
};

const userService = createUserService({ deps });
```

Functions never read `process.env`. They receive typed config through deps.

---

## Multiple Sources

In production, configuration comes from multiple places:

- `process.env` (non-sensitive config only: PORT, NODE_ENV, etc.)
- `.env` files (development only, never in production)
- AWS Secrets Manager (production secrets, loaded into memory)
- GCP Secret Manager (production secrets, loaded into memory)
- HashiCorp Vault (production secrets, loaded into memory)

**Node.js Native Support:** As of Node.js 20.6+, you can use the `--env-file` flag to load `.env` files without external dependencies like `dotenv`. While this reduces dependency bloat for local development, the same security rules apply: `.env` files are for non-sensitive local config only. Production secrets still belong in secret managers.

**Security Note:** Never store secrets in `process.env`. Environment variables are accessible to child processes, can leak through `/proc/self/environ` on Linux, and may appear in error messages or logs. Load secrets from secret managers into memory only.

You need to load from multiple sources and merge them:

```typescript
import { resolveAsync } from 'node-env-resolver';
import { processEnv, dotenv } from 'node-env-resolver/resolvers';
import { postgres, string } from 'node-env-resolver/validators';
import { awsSecrets } from 'node-env-resolver-aws';

const config = await resolveAsync({
  resolvers: [
    // Non-sensitive config from process.env (safe)
    [processEnv(), {
      PORT: 3000,
      NODE_ENV: ['development', 'production'] as const,
    }],
    // .env only in development (never in production)
    [dotenv(), {
      DATABASE_URL: postgres(),
    }],
    // Secrets loaded directly into memory (never touch process.env)
    [awsSecrets({ secretId: 'prod/secrets' }), {
      API_KEY: string(),
      DATABASE_PASSWORD: string(),
    }],
  ],
  options: {
    priority: 'last',  // Later resolvers override earlier ones
  },
});
```

The `awsSecrets` resolver loads secrets into the config object in memory. They never enter `process.env`, protecting them from leaks.

**Ephemeral Credentials:** Modern secret managers can generate time-limited, dynamic credentials instead of static secrets. For example, AWS Secrets Manager can provide short-lived database credentials that your app refreshes at the boundary. If a credential leaks, its short lifetime limits the blast radius compared to long-lived secrets.

```typescript
// Ephemeral credentials pattern
const config = await resolveAsync({
  resolvers: [
    [awsSecrets({
      secretId: 'prod/db-creds',  // Rotated by Secrets Manager; resolved again on each start
    }), {
      DB_USERNAME: string(),
      DB_PASSWORD: string(),  // Short-lived, auto-rotated
    }],
  ],
});
```

**Priority modes:**

- `priority: 'last'` (default). Production: cloud secrets override local env
- `priority: 'first'`. Development: local overrides override cloud (with early termination for performance)

### Secrets as References

A dedicated secrets resolver needs its own block in the schema. A lighter option: keep one schema and let the variable's value be a pointer. In production the deployment sets `JWT_SECRET=aws-sm://course-catalogue-api/jwt-secret` and `DATABASE_URL=aws-sm://course-catalogue-api/database-url`. The environment holds only the reference; the resolver fetches the value from AWS Secrets Manager at startup, into the config object.

```typescript
import { resolveAsync, type ReferenceHandler } from 'node-env-resolver';
import { awsSecretHandler } from 'node-env-resolver-aws';
import { fromObject } from 'node-env-resolver/resolvers';

export type ConfigDeps = { references: Record<string, ReferenceHandler> };
export const defaultConfigDeps: ConfigDeps = { references: { 'aws-sm': awsSecretHandler } };

export const resolveEnv = (env: Env, schema: Schema, deps = defaultConfigDeps) =>
  resolveAsync({
    resolvers: [[fromObject(env), schema]],
    references: { handlers: deps.references },
  });
```

Locally, the same variables hold plain values (or are unset and fall back to dev defaults), so nothing about the app changes between a laptop and production. Only the values do.

The handler is a dependency, so a test passes a fake Secrets Manager, a map from reference to value, and checks that the resolved config holds the secret, never the `aws-sm://` string. A reference that cannot be fetched fails startup like any other bad value. The [worked example](https://github.com/jagreehal/production-api-design-patterns) does this in `packages/core/src/config.ts`.

---

## Dependency Injection for Testability

Following the `fn(args, deps)` pattern, configuration resolution accepts resolvers as parameters:

```typescript
// config.ts
import { resolveAsync, type Resolver } from 'node-env-resolver';
import { processEnv } from 'node-env-resolver/resolvers';
import { awsSecrets } from 'node-env-resolver-aws';
import { postgres, string, number } from 'node-env-resolver/validators';

const schema = {
  PORT: number({ default: 3000 }),
  DATABASE_URL: postgres(),
  API_KEY: string(),
};

export async function getConfig(
  resolvers: Resolver[] = [
    processEnv(),
    awsSecrets({ secretId: 'my-app' }),
  ]
) {
  return resolveAsync({
    resolvers: resolvers.map((r): [Resolver, typeof schema] => [r, schema]),
  });
}
```

Now your tests can inject mock resolvers:

```typescript
// config.test.ts
import { getConfig } from './config';

it('should resolve configuration', async () => {
  const mockResolver = {
    name: 'test-env',
    load: async () => ({
      DATABASE_URL: 'postgres://test:5432/testdb',
      API_KEY: 'test-key',
    }),
    loadSync: () => ({
      DATABASE_URL: 'postgres://test:5432/testdb',
      API_KEY: 'test-key',
    }),
  };

  const config = await getConfig([mockResolver]);

  expect(config.DATABASE_URL).toBe('postgres://test:5432/testdb');
  expect(config.API_KEY).toBe('test-key');
  expect(config.PORT).toBe(3000); // default value
});
```

You don't need `vi.mock()`. Pass a resolver object, the same dependency injection pattern used throughout.

---

## Type Safety

The configuration is typed. TypeScript knows what you have:

```typescript
const config = resolve({
  PORT: 3000,
  NODE_ENV: ['development', 'production'] as const,
  DEBUG: false,
  API_KEY: string({ optional: true }),
});

// TypeScript infers:
// config.PORT: number
// config.NODE_ENV: 'development' | 'production'
// config.DEBUG: boolean
// config.API_KEY: string | undefined
```

You drop the `string | undefined` checks and casts, because the types match what you loaded.

---

## Validation at the Boundary

Like input validation, configuration validation happens at the boundary:

```typescript
// ✅ Good: Validate at startup
const config = resolve({
  DATABASE_URL: postgres(),  // Validates PostgreSQL URL format
  PORT: number({ min: 1, max: 65535 }),  // Validates port range
  API_KEY: string({ min: 32 }),  // Validates minimum length
});

// ❌ Bad: Validate in business functions
async function getUser(args, deps) {
  if (!deps.config.DATABASE_URL.startsWith('postgres://')) {
    throw new Error('Invalid database URL');
  }
  // ...
}
```

If configuration is invalid, the app fails to start. You find out at deploy time, before a user hits the broken feature.

---

## Security Policies

In production, you want to enforce where secrets come from and prevent them from entering `process.env`:

```typescript
const config = await resolveAsync({
  resolvers: [
    // Only non-sensitive config from process.env
    [processEnv(), { 
      PORT: 3000,
      NODE_ENV: ['production'] as const,
    }],
    // Secrets loaded directly into memory, never in process.env
    [awsSecrets({ secretId: 'prod/secrets' }), {
      DATABASE_PASSWORD: string(),
      API_KEY: string(),
    }],
  ],
  options: {
    policies: {
      // Force secrets to come from AWS, never from .env or process.env
      enforceAllowedSources: {
        DATABASE_PASSWORD: ['aws-secrets'],
        API_KEY: ['aws-secrets'],
      },
      // Block .env files in production (default behavior)
      allowDotenvInProduction: false,
    },
    // Prevent secrets from being written to process.env (an option, not a policy)
    preventProcessEnvWrite: true,
  },
});
```

If someone tries to load secrets from `.env` or `process.env` in production, it fails with a clear error. Secrets stay in memory only, never exposed to the process environment. The resolver enforces this at the boundary.

**The risks:**

- `process.env` is accessible to child processes
- On Linux, `/proc/self/environ` exposes all environment variables
- Error messages and logs may include environment variables
- Secrets in memory are isolated to your application process

---

## Secret Scanning in CI

Runtime policies protect production, but they don't stop a credential from being committed. Secret leakage, committing credentials, ranks as a "Severe" technical impact in modern security standards.

**Pre-check rule:** Run secret scanning in CI to catch leaked credentials before they reach production:

```yaml
# .github/workflows/security.yml
name: Security Checks

on: [push, pull_request]

jobs:
  secret-scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0  # Full history for thorough scanning

      - name: TruffleHog Secret Scan
        uses: trufflesecurity/trufflehog@main
        with:
          extra_args: --only-verified
```

**Two layers:** Boundary validation loads secrets in production. Secret scanning keeps them out of git. The defenses complement each other.

Tools like **TruffleHog** and **Gitleaks** scan commit history beyond current files, catching secrets that someone committed and then "deleted" (but that still exist in git history).

---

## One Schema, Every Variable

The schema is the single list of every variable the app reads. Give each one its description, an example value and whether it is a secret, next to its default:

```typescript
import { secret, number, withMeta } from 'node-env-resolver/validators';

export const schema = {
  PORT: withMeta(number({ default: 3001, min: 0, max: 65_535 }), {
    description: '0 picks a free port (the smoke test uses it).',
  }),
  // secret(): masked in debug views and checks. A connection string carries its password.
  DATABASE_URL: withMeta(secret({ optional: true }), {
    description: 'postgres://user:password@host:5432/db. Required in production.',
    example: 'postgres://localhost:5432/course_catalogue',
  }),
};
```

Then generate `.env.example` from it instead of writing it by hand:

```json
"env:example": "ner describe --schema src/env.schema.ts --format dotenv > .env.example"
```

A hand-written `.env.example` drifts: someone adds a variable to the code and forgets the file. Make CI regenerate it and fail on any difference:

```yaml
- name: .env.example matches the API's env schema
  working-directory: apps/api
  run: pnpm -s env:example && git diff --exit-code .env.example
```

Now the docs a new developer copies, the validation at startup, and the secrets that get masked all come from one place.

---

## The Composition Root

Configuration resolution happens in your **Composition Root**, where you wire everything together:

```typescript
// main.ts (Composition Root)
import { resolveAsync } from 'node-env-resolver';
import { processEnv } from 'node-env-resolver/resolvers';
import { awsSecrets } from 'node-env-resolver-aws';
import { postgres, string, number } from 'node-env-resolver/validators';
import { createUserService } from './services/user';
import { createDb } from './infra/db';

// 1. Resolve configuration (fails fast if invalid)
//    Secrets loaded into memory, never in process.env
const config = await resolveAsync({
  resolvers: [
    // Non-sensitive config from process.env
    [processEnv(), {
      PORT: number({ default: 3000 }),
      NODE_ENV: ['development', 'production'] as const,
    }],
    // Secrets loaded directly into memory from AWS
    [awsSecrets({ secretId: 'my-app' }), {
      DATABASE_URL: postgres(),
      API_KEY: string(),
    }],
  ],
  options: {
    preventProcessEnvWrite: true,  // Secrets never touch process.env
  },
});

// 2. Create infrastructure with validated config
//    config.DATABASE_URL and config.API_KEY are in memory only
const db = createDb(config.DATABASE_URL);

// 3. Wire services
//    Secrets passed via dependency injection, never exposed
const deps = { db, apiKey: config.API_KEY };
const userService = createUserService({ deps });

// 4. Start server
const app = createApp({ userService });
app.listen(config.PORT);
```

Configuration is validated once, at startup. Your business functions receive typed, validated values via dependency injection.

One-off jobs read config the same way, through the same resolver, but ask only for what they use. A migration job needs the database, not the token keys:

```typescript
// migrate.ts: run once per deploy, before the new version starts
const { DATABASE_URL } = await resolveEnv(process.env, { DATABASE_URL: schema.DATABASE_URL });
await migrateDatabase(DATABASE_URL ?? DEFAULT_DATABASE_URL);
```

Because it goes through the same resolver, `DATABASE_URL=aws-sm://...` works in the job too, and the job does not fail for want of a `JWT_SECRET` it never uses.

---

## The "Pit of Success" Configuration Checklist

Follow these rules to keep configuration secure in production:

### Fail-Fast Startup

The application must exit with code 1 if a required variable fails validation at startup. Don't let invalid configuration propagate to runtime errors.

```typescript
// ✅ Application exits immediately if DATABASE_URL is missing or invalid
const config = resolve({
  DATABASE_URL: postgres(),  // Validates format at startup
});
```

### Strict Source Separation

| Source | Use For | Never Use For |
|--------|---------|---------------|
| `process.env` | Port, Node Env, per-deployment switches | API Keys, DB Passwords, runtime flags |
| Secret Managers | API Keys, DB Passwords, Tokens | Static config |
| `.env` files | Local development only | Production |

### No Side-Effects

Use `preventProcessEnvWrite` to ensure secrets pulled from cloud managers stay in memory and don't "pollute" the global environment:

```typescript
options: {
  preventProcessEnvWrite: true,  // Secrets never touch process.env
}
```

### Injected Resolvers

Never hardcode `process.env` in business logic. Always pass configuration via dependency injection so it can be mocked in unit tests:

```typescript
// ✅ Testable: resolver is a parameter
export async function getConfig(resolvers = defaultResolvers) { ... }

// ❌ Untestable: hardcoded dependency
const config = resolve(process.env);  // Can't mock in tests
```

### Ephemeral Over Static

Prefer short-lived, auto-rotating credentials over long-lived secrets. If a credential leaks, automatic expiration limits the blast radius.

### Pre-Commit Scanning

Run TruffleHog or Gitleaks to catch committed secrets before they reach production. Boundary validation is one line of defense; scanning adds another.

---

## Quick Reference

| Principle | Implementation |
|-----------|----------------|
| Fail fast | `resolve()` validates at startup |
| Type safety | Schema inference provides exact types |
| Testability | Resolvers as parameters |
| Memory isolation | `preventProcessEnvWrite: true` |
| Source control | `enforceAllowedSources` policy |
| Ephemeral secrets | Rotation in the secret manager, resolved again at startup |
| Pre-commit scanning | TruffleHog/Gitleaks in CI |
| Secrets as references | `aws-sm://` values, resolved at startup |
| One source | Schema with `withMeta`; `.env.example` generated, checked in CI |
| One-off jobs | Same resolver, only the variables the job reads |

---

## What's Next

We've established patterns. Functions take object parameters. Dependencies are injected. Infrastructure stays separate. Configuration is validated at startup.

Next, the HTTP boundary, where your validated, typed, resilient code meets the outside world.

---

*Next: [API Design Patterns](..//api). Building production-ready HTTP APIs.*

