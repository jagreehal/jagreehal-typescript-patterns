import assert from 'node:assert/strict';
import { test } from 'node:test';
import mcp from './functions/mcp.mts';

async function call(name: string, args: Record<string, string>) {
  const response = await mcp(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  assert.equal(response.status, 200);
  // The reply is plain JSON or a single server-sent event
  const body = await response.text();
  const { result } = JSON.parse(body.match(/^data: (\{.*)$/m)?.[1] ?? body);
  return { text: result.content[0].text as string, isError: result.isError };
}

test('a plain-English question finds the right page', async () => {
  const { text } = await call('search_patterns', { query: 'how do I return typed errors instead of throwing?' });
  assert.equal(JSON.parse(text)[0].slug, 'errors');
});

test('a query that matches nothing says so', async () => {
  const { text } = await call('search_patterns', { query: 'zzqqxx' });
  assert.match(text, /No pages matched/);
});

test('nested and index pages can be read by slug', async () => {
  assert.match((await call('get_pattern', { slug: 'react/forms' })).text, /patterns\/react\/forms\/\n\n---\ntitle:/);
  assert.match((await call('get_pattern', { slug: 'react' })).text, /React Architecture/);
});

test('an unknown slug is an error that lists the real ones', async () => {
  const { text, isError } = await call('get_pattern', { slug: '../../../package' });
  assert.equal(isError, true);
  assert.match(text, /react\/forms/);
});
