/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test } from './fixtures.js';
import { setServerContent } from './test-helpers.js';
import type { TestServer } from './testserver/index.js';

test.skip(({ mcpMode }) => Boolean(mcpMode), 'MCP mode only');

/** Navigate, and fail the test if the page did not load: a navigation that broke
 *  for an unrelated reason produces the same server hit count as a cache hit. */
async function navigateOk(client: Client, url: string): Promise<void> {
  const response = await client.callTool({
    name: 'browser_navigate',
    arguments: { url },
  });
  expect(response.isError).toBeFalsy();
}

/** Serve two distinct pages that share one long-lived cacheable script. Because
 *  the pages differ, a second navigation only re-requests the script when the
 *  HTTP cache is off, so the hit count reads back the cache state directly.
 *  Returns the hit counter. */
function serveCacheProbe(server: TestServer): () => number {
  let hits = 0;
  server.route('/cached.js', (_req, res) => {
    hits++;
    res.writeHead(200, {
      'Content-Type': 'text/javascript',
      'Cache-Control': 'max-age=3600',
    });
    res.end('globalThis.cacheProbe = true;');
  });
  for (const path of ['/cache-a', '/cache-b']) {
    setServerContent(
      server,
      path,
      '<title>Cache</title><script src="/cached.js"></script>'
    );
  }
  return () => hits;
}

test('browser_route abort fails a matched request', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=network'] });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_route',
    arguments: {
      pattern: '**/api/fail',
      abort: true,
      abortErrorCode: 'connectionrefused',
    },
  });

  const result = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function:
        "async () => { try { await fetch('/api/fail'); return 'ok'; } catch { return 'failed'; } }",
    },
  });
  expect(result).toHaveResponse({ result: expect.stringContaining('failed') });

  const list = await client.callTool({
    name: 'browser_route_list',
    arguments: {},
  });
  expect(list).toHaveResponse({
    result: expect.stringContaining('abort=connectionrefused'),
  });
});

test('browser_route sets response headers on a mock', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=network'] });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_route',
    arguments: {
      pattern: '**/api/data',
      body: '{"mocked":true}',
      contentType: 'application/json',
      responseHeaders: ['X-Test: yes'],
    },
  });

  const headerVal = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function:
        "async () => { const r = await fetch('/api/data'); return r.headers.get('x-test'); }",
    },
  });
  expect(headerVal).toHaveResponse({ result: expect.stringContaining('yes') });
});

test('browser_route modifyResponse overlays the real response body', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=network'] });
  setServerContent(server, '/', '<title>Net</title>');
  server.setContent('/api/real', '{"real":1}', 'application/json');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_route',
    arguments: {
      pattern: '**/api/real',
      modifyResponse: true,
      body: '{"overlaid":true}',
    },
  });

  const result = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function:
        "async () => { const r = await fetch('/api/real'); return await r.text(); }",
    },
  });
  expect(result).toHaveResponse({
    result: expect.stringContaining('overlaid'),
  });
});

test('browser_cache_set toggles the HTTP cache (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const off = await client.callTool({
    name: 'browser_cache_set',
    arguments: { enabled: false },
  });
  expect(off).toHaveResponse({
    result: expect.stringContaining('cache disabled'),
  });

  const on = await client.callTool({
    name: 'browser_cache_set',
    arguments: { enabled: true },
  });
  expect(on).toHaveResponse({
    result: expect.stringContaining('cache enabled'),
  });
});

test('browser_route adds request headers on the pass-through path', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=network'] });
  setServerContent(server, '/', '<title>Net</title>');
  // Echo back the value of an injected request header so we can assert it
  // actually reached the server through the fallback (header-edit) path.
  server.route('/echo', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`x-injected=${req.headers['x-injected'] ?? 'none'}`);
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  // No body/status/responseHeaders -> pass-through (fallback) with header edits.
  await client.callTool({
    name: 'browser_route',
    arguments: {
      pattern: '**/echo',
      headers: ['X-Injected: abc'],
    },
  });

  const echoed = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function:
        "async () => { const r = await fetch('/echo'); return await r.text(); }",
    },
  });
  expect(echoed).toHaveResponse({
    result: expect.stringContaining('x-injected=abc'),
  });
});

test('browser_throttle accepts presets, custom values, and none (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const preset = await client.callTool({
    name: 'browser_throttle',
    arguments: { preset: 'slow-3g' },
  });
  expect(preset).toHaveResponse({ result: expect.stringContaining('slow-3g') });

  const custom = await client.callTool({
    name: 'browser_throttle',
    arguments: { downloadKbps: 1000, latencyMs: 100 },
  });
  expect(custom).toHaveResponse({
    result: expect.stringContaining('1000 kbps down'),
  });

  const cleared = await client.callTool({
    name: 'browser_throttle',
    arguments: { preset: 'none' },
  });
  expect(cleared).toHaveResponse({
    result: expect.stringContaining('cleared'),
  });
});

test('browser_throttle errors when nothing is specified (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const result = await client.callTool({
    name: 'browser_throttle',
    arguments: {},
  });
  expect(result.isError).toBe(true);
});

test('cache/throttle tools are registered on chromium', async ({
  startClient,
}) => {
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  const toolNames = (await client.listTools()).tools.map((t) => t.name);
  expect(toolNames).toContain('browser_cache_set');
  expect(toolNames).toContain('browser_throttle');
});

test('cache/throttle tools are hidden on firefox', async ({ startClient }) => {
  const { client } = await startClient({
    args: ['--caps=network', '--browser=firefox'],
  });
  const toolNames = (await client.listTools()).tools.map((t) => t.name);
  expect(toolNames).not.toContain('browser_cache_set');
  expect(toolNames).not.toContain('browser_throttle');
});

test('browser_route removeHeaders drops a request header', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=network'] });
  setServerContent(server, '/', '<title>Net</title>');
  server.route('/echo2', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`x-drop=${req.headers['x-drop'] ?? 'none'}`);
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_route',
    arguments: { pattern: '**/echo2', removeHeaders: 'x-drop' },
  });

  const echoed = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function:
        "async () => { const r = await fetch('/echo2', { headers: { 'X-Drop': 'remove-me' } }); return await r.text(); }",
    },
  });
  expect(echoed).toHaveResponse({
    result: expect.stringContaining('x-drop=none'),
  });
});

test('browser_network_reset removes active routes', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=network'] });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_route',
    arguments: {
      pattern: '**/api/x',
      body: '{"mock":1}',
      contentType: 'application/json',
    },
  });

  const reset = await client.callTool({
    name: 'browser_network_reset',
    arguments: {},
  });
  expect(reset).toHaveResponse({
    result: expect.stringContaining('Network reset'),
  });

  const list = await client.callTool({
    name: 'browser_route_list',
    arguments: {},
  });
  expect(list).toHaveResponse({
    result: expect.stringContaining('No active routes'),
  });
});

test('the HTTP cache is disabled by default (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--browser=chromium'] });
  const hits = serveCacheProbe(server);

  await navigateOk(client, `${server.PREFIX}cache-a`);
  await navigateOk(client, `${server.PREFIX}cache-b`);

  expect(hits()).toBe(2);
});

test('--enable-cache opts back into HTTP caching (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--browser=chromium', '--enable-cache'],
  });
  const hits = serveCacheProbe(server);

  await navigateOk(client, `${server.PREFIX}cache-a`);
  await navigateOk(client, `${server.PREFIX}cache-b`);

  expect(hits()).toBe(1);
});

test('network.cacheEnabled in the config file opts back into HTTP caching (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--browser=chromium'],
    config: { network: { cacheEnabled: true } },
  });
  const hits = serveCacheProbe(server);

  await navigateOk(client, `${server.PREFIX}cache-a`);
  await navigateOk(client, `${server.PREFIX}cache-b`);

  expect(hits()).toBe(1);
});

test('a tab opened while offline stays offline (chromium)', async ({
  startClient,
  server,
}) => {
  // A fresh page has no cache state recorded yet, so opening one is what makes
  // the cache default hit the browser for real while offline. That push carries
  // an `offline: false` in the CDP network emulation Playwright's own setOffline
  // uses, and it must not put the tab online behind the user's back.
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  setServerContent(server, '/', '<title>Net</title>');
  await navigateOk(client, server.PREFIX);

  await client.callTool({
    name: 'browser_network_state_set',
    arguments: { state: 'offline' },
  });
  const opened = await client.callTool({
    name: 'browser_tab_new',
    arguments: { url: server.PREFIX },
  });
  expect(opened.isError).toBe(true);

  // Going back online has to work from that state, i.e. the offline flag the
  // browser holds still agrees with the one the server tracks.
  await client.callTool({
    name: 'browser_network_state_set',
    arguments: { state: 'online' },
  });
  await navigateOk(client, server.PREFIX);
});

test('the cache default does not reach cross-origin iframes (chromium)', async ({
  startClient,
  server,
}) => {
  // Site isolation gives a cross-origin iframe its own target, and the CDP
  // session that carries the cache state is attached to the page target only, so
  // a subresource inside such a frame still comes from cache. Pinned here and
  // called out in the README, because it is the one hole in "every request hits
  // the network"; closing it needs per-frame CDP attach, which is a separate job.
  const { client } = await startClient({ args: ['--browser=chromium'] });
  const hits = serveCacheProbe(server);
  // The frame document itself is uncacheable and counted, so a frame that failed
  // to load cannot masquerade as a cache hit on the script inside it.
  let frameLoads = 0;
  server.route('/frame-doc', (_req, res) => {
    frameLoads++;
    res.writeHead(200, {
      'Content-Type': 'text/html',
      'Cache-Control': 'no-store',
    });
    res.end('<!DOCTYPE html><script src="/cached.js"></script>');
  });
  for (const path of ['/frame-a', '/frame-b']) {
    setServerContent(
      server,
      path,
      `<title>Frame host</title><iframe src="${server.CROSS_PROCESS_PREFIX}frame-doc"></iframe>`
    );
  }

  await navigateOk(client, `${server.PREFIX}frame-a`);
  await navigateOk(client, `${server.PREFIX}frame-b`);

  expect(frameLoads).toBe(2);
  expect(
    hits(),
    'a 2 here means cross-origin frames are now covered: close the gap in the README and flip this pin'
  ).toBe(1);
});

test('the cache default does not reach worker requests (chromium)', async ({
  startClient,
  server,
}) => {
  // A dedicated worker is its own CDP target, like a cross-origin frame above, so
  // requests it makes still come from cache. Pinned and documented for the same
  // reason: covering it needs per-target CDP attach.
  const { client } = await startClient({ args: ['--browser=chromium'] });
  const hits = serveCacheProbe(server);
  server.route('/worker.js', (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/javascript',
      'Cache-Control': 'no-store',
    });
    res.end("fetch('/cached.js').then(() => postMessage('done'));");
  });
  for (const path of ['/worker-a', '/worker-b']) {
    setServerContent(
      server,
      path,
      `<title>Worker host</title><body></body><script>
         const w = new Worker('/worker.js');
         w.onmessage = () => { document.body.textContent = 'worker done'; };
       </script>`
    );
  }

  // Waiting on visible text, not the title: it has to fail loudly if the worker
  // never ran, otherwise the hit count below would prove nothing.
  const waitForWorker = async () => {
    const waited = await client.callTool({
      name: 'browser_wait_for',
      arguments: { text: 'worker done' },
    });
    expect(waited.isError).toBeFalsy();
  };

  await navigateOk(client, `${server.PREFIX}worker-a`);
  await waitForWorker();
  await navigateOk(client, `${server.PREFIX}worker-b`);
  await waitForWorker();

  expect(
    hits(),
    'a 2 here means worker requests are now covered: close the gap in the README and flip this pin'
  ).toBe(1);
});

test('the cache state can be changed while offline (chromium)', async ({
  startClient,
  server,
}) => {
  // Backs browser_cache_set's "safe to combine with browser_network_state_set
  // offline". Toggling the cache is the one flow that sends a fresh
  // emulateNetworkConditions — carrying offline: false — to a page that
  // Playwright has already put offline; the page has to stay offline.
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_network_state_set',
    arguments: { state: 'offline' },
  });
  await client.callTool({
    name: 'browser_cache_set',
    arguments: { enabled: true },
  });

  const navigated = await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
  expect(navigated.isError).toBe(true);
});

test('an active throttle cancels offline mode on the next navigation (chromium)', async ({
  startClient,
  server,
}) => {
  // Pins the limitation browser_throttle warns about: throttling installs real
  // network conditions on our CDP session, and those carry an `offline: false`
  // that supersedes Playwright's setOffline. The cache default alone does not do
  // this (see the test above), which is why only throttling carries the warning.
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  setServerContent(server, '/', '<title>Net</title>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_throttle',
    arguments: { preset: 'slow-3g' },
  });
  await client.callTool({
    name: 'browser_network_state_set',
    arguments: { state: 'offline' },
  });

  const navigated = await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
  expect(navigated.isError).toBeFalsy();
});

test.describe(() => {
  test.use({ mcpBrowser: '' });
  test('the header fallback keeps firefox off the cache', async ({
    startClient,
    server,
  }) => {
    const { client } = await startClient({
      args: ['--browser=firefox', '--caps=network'],
    });
    const hits = serveCacheProbe(server);

    const navigated = await client.callTool({
      name: 'browser_navigate',
      arguments: { url: `${server.PREFIX}cache-a` },
    });
    // Skip the test if there's an error (browser not available)
    if (navigated.isError) {
      test.skip();
      return;
    }
    await navigateOk(client, `${server.PREFIX}cache-b`);

    expect(hits()).toBe(2);

    // The reset tool has to describe the mechanism this engine actually uses,
    // rather than claim a CDP cache/throttle state it never had.
    const reset = await client.callTool({
      name: 'browser_network_reset',
      arguments: {},
    });
    expect(reset).toHaveResponse({
      result: expect.stringContaining('no-cache request headers'),
    });
  });

  test('webkit has no cache control', async ({ startClient, server }) => {
    // WebKit serves subresources from its own cache without consulting the
    // network layer, so no-cache request headers change nothing — which is why
    // the fallback skips it. Pinned so a future engine change is noticed.
    const { client } = await startClient({
      args: ['--browser=webkit', '--caps=network'],
    });
    const hits = serveCacheProbe(server);

    const navigated = await client.callTool({
      name: 'browser_navigate',
      arguments: { url: `${server.PREFIX}cache-a` },
    });
    // Skip the test if there's an error (browser not available)
    if (navigated.isError) {
      test.skip();
      return;
    }
    await navigateOk(client, `${server.PREFIX}cache-b`);

    expect(
      hits(),
      'a 2 here means webkit now honours the no-cache headers: re-enable the fallback for it in applyCacheHeaderFallback'
    ).toBe(1);

    // And the reset tool must not claim a cache state this engine does not have.
    const reset = await client.callTool({
      name: 'browser_network_reset',
      arguments: {},
    });
    expect(reset).toHaveResponse({
      result: expect.stringContaining('no HTTP cache or throttle control'),
    });
  });

  test('firefox honours --enable-cache', async ({ startClient, server }) => {
    const { client } = await startClient({
      args: ['--browser=firefox', '--enable-cache'],
    });
    const hits = serveCacheProbe(server);

    const navigated = await client.callTool({
      name: 'browser_navigate',
      arguments: { url: `${server.PREFIX}cache-a` },
    });
    // Skip the test if there's an error (browser not available)
    if (navigated.isError) {
      test.skip();
      return;
    }
    await navigateOk(client, `${server.PREFIX}cache-b`);

    expect(hits()).toBe(1);
  });
});

test('browser_network_reset restores the configured cache default (chromium)', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({
    args: ['--caps=network', '--browser=chromium'],
  });
  const hits = serveCacheProbe(server);

  await navigateOk(client, `${server.PREFIX}cache-a`);
  expect(hits()).toBe(1);

  await client.callTool({
    name: 'browser_cache_set',
    arguments: { enabled: true },
  });
  await navigateOk(client, `${server.PREFIX}cache-b`);
  // Served from the entry the first navigation stored: disabling the cache stops
  // reads, not writes, so re-enabling it makes the stored script available again.
  expect(hits()).toBe(1);

  const reset = await client.callTool({
    name: 'browser_network_reset',
    arguments: {},
  });
  expect(reset).toHaveResponse({
    result: expect.stringContaining('cache disabled'),
  });

  await navigateOk(client, `${server.PREFIX}cache-a`);
  expect(hits()).toBe(2);
});
