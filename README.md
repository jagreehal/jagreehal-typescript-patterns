# TypeScript Patterns

Production-ready patterns for building **testable**, **type-safe**, and **observable** TypeScript applications.

## Documentation

**[Read the full documentation](https://jagreehal.github.io/jagreehal-typescript-patterns/)**

## Use with Your AI Assistant

**[➕ Add to Claude](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=TypeScript%20Patterns&connectorUrl=https%3A%2F%2Ftypescript-patterns.netlify.app%2Fmcp)** · [Codex, Cursor, VS Code and more](https://jagreehal.github.io/jagreehal-typescript-patterns/use-with-ai/)

### MCP server

Ask about any pattern in your chat, and your assistant looks it up in the guide and links to the page. Free, read-only, no account needed.

```text
https://typescript-patterns.netlify.app/mcp
```

```bash
# Claude Code
claude mcp add --transport http --scope user typescript-patterns https://typescript-patterns.netlify.app/mcp

# Codex
codex mcp add typescript-patterns --url https://typescript-patterns.netlify.app/mcp
```

### Agent skills

The patterns also ship as [Agent Skills](./skills) that coding agents such as Claude Code, Cursor and Codex apply while writing code:

```bash
npx skills add jagreehal/jagreehal-typescript-patterns            # pick from the list
npx skills add jagreehal/jagreehal-typescript-patterns --skill ts-errors
```

## The Core Pattern

Everything starts with one function signature:

```typescript
fn(args, deps)
```

- **args**: What varies per call (userId, input data)
- **deps**: Injected collaborators (database, mailer, other functions); the logger and tracer are module imports, not deps

This signature makes each function testable and composable, and puts its dependencies in plain sight.

## Development

```bash
pnpm install
pnpm dev     # docs site
pnpm test    # MCP server tests
```

Pushing to `main` deploys the docs to GitHub Pages and the MCP server (`netlify/functions/mcp.mts`) to Netlify.
