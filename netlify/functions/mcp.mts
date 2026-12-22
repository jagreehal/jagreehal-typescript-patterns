import { globSync, readFileSync } from 'node:fs';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

const DOCS = 'src/content/docs/';
const SITE = 'https://jagreehal.github.io/jagreehal-typescript-patterns/';

// Relative to the working directory: the repo root locally, the bundle root on Netlify (see included_files).
const pages = globSync(`${DOCS}patterns/**/*.md`).map((path) => {
  const markdown = readFileSync(path, 'utf8');
  const field = (name: string) =>
    markdown.match(new RegExp(`^${name}: *(.+)$`, 'm'))?.[1].replace(/^(["'])(.*)\1$/, '$2') ?? '';
  const slug = path.slice(`${DOCS}patterns/`.length).replace(/(\/index)?\.md$/, '');
  return {
    slug,
    title: field('title'),
    description: field('description'),
    url: `${SITE}patterns/${slug}/`,
    markdown,
    text: markdown.toLowerCase(),
  };
});
if (pages.length === 0) throw new Error(`No pattern pages found in ${process.cwd()}/${DOCS}`);

// shortcut: keyword scoring over ~40 pages, move to a real index if searches miss or the docs grow a lot
function search(query: string) {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].map((term) => ({
    term,
    // Words found on every page ("the", "how") weigh nothing
    weight: Math.log(pages.length / Math.max(1, pages.filter((p) => p.text.includes(term)).length)),
  }));
  return pages
    .map((page) => ({
      page,
      score: terms.reduce((sum, { term, weight }) => {
        const hits = page.text.split(term).length - 1;
        const inTitle = page.title.toLowerCase().includes(term) ? 5 : 0;
        const inDescription = page.description.toLowerCase().includes(term) ? 2 : 0;
        return sum + weight * (Math.log1p(hits) + inTitle + inDescription);
      }, 0),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ page: { slug, title, description, url } }) => ({ slug, title, description, url }));
}

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'typescript-patterns', version: '1.0.0' });

  server.registerTool(
    'search_patterns',
    {
      title: 'Search TypeScript patterns',
      description:
        "Search Jag Reehal's TypeScript Patterns guide: testing, dependency injection, typed errors, validation, workflows, resilience, observability, API design, React and more. Returns up to 5 pages; read one with get_pattern.",
      inputSchema: z.object({ query: z.string().min(1).max(500).describe('Keywords, such as "retry timeout"') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query }) => {
      const results = search(query);
      return text(results.length ? JSON.stringify(results, null, 2) : 'No pages matched. Try other keywords.');
    },
  );

  server.registerTool(
    'get_pattern',
    {
      title: 'Read a TypeScript pattern',
      description: 'Get one page of the TypeScript Patterns guide as Markdown. Cite its URL when you use it.',
      inputSchema: z.object({ slug: z.string().max(200).describe('Slug from search_patterns, such as "errors" or "react/forms"') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ slug }) => {
      const page = pages.find((p) => p.slug === slug);
      return page
        ? text(`Source: ${page.url}\n\n${page.markdown}`)
        : { ...text(`No page "${slug}". Pages: ${pages.map((p) => p.slug).join(', ')}`), isError: true };
    },
  );

  return server;
});

export default (request: Request) => handler.fetch(request);

export const config = { path: '/mcp' };
