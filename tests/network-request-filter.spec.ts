/**
 * browser_network_requests must return the requests that match a filter, not
 * every request that shares a URL and method with one that matches.
 */

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test } from './fixtures.js';
import { setServerContent } from './test-helpers.js';
import type { TestServer } from './testserver/index.js';

/** Answer `path` with 200 the first time and 500 every time after. */
function serveStatusFlip(server: TestServer, path: string): void {
  let hits = 0;
  server.route(path, (_req, res) => {
    hits++;
    res.writeHead(hits === 1 ? 200 : 500, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end('{}');
  });
}

/** Load a page, then fetch `path` twice from it, one request after the other. */
async function fetchTwice(
  client: Client,
  server: TestServer,
  path: string
): Promise<void> {
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const fetched = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function: `async () => { await fetch('${path}'); await fetch('${path}'); }`,
    },
  });
  expect(fetched.isError).toBeFalsy();
}

/** The listed request lines for `path`, in the order the tool printed them. */
function requestLinesFor(text: string, path: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('[GET]') && line.includes(path));
}

test('a status filter returns only the request with that status, not its twin', async ({
  client,
  server,
}) => {
  serveStatusFlip(server, '/api/flaky');
  await fetchTwice(client, server, '/api/flaky');

  const response = await client.callTool({
    name: 'browser_network_requests',
    arguments: { statusRanges: [{ min: 500, max: 599 }] },
  });
  const text = response.content[0].text;

  const lines = requestLinesFor(text, '/api/flaky');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('=> [500]');
  expect(text).not.toContain('=> [200]');
  expect(text).toContain('Filter Summary: 1/');
});

test('a URL filter returns every request to a matching URL', async ({
  client,
  server,
}) => {
  serveStatusFlip(server, '/api/twice');
  await fetchTwice(client, server, '/api/twice');

  const response = await client.callTool({
    name: 'browser_network_requests',
    arguments: { urlPatterns: ['/api/twice'] },
  });
  const text = response.content[0].text;

  // Same URL and method, different status: both match, both are listed.
  const lines = requestLinesFor(text, '/api/twice');
  expect(lines).toHaveLength(2);
  expect(lines.some((line) => line.includes('=> [200]'))).toBe(true);
  expect(lines.some((line) => line.includes('=> [500]'))).toBe(true);
  expect(text).toContain('Filter Summary: 2/');
});
