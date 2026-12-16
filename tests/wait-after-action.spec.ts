import { expect, test } from './fixtures';
import { setServerContent } from './test-helpers';

test.skip(({ mcpMode }) => mcpMode, 'MCP mode only');

// The limit for requests that never end is 15 seconds. An action whose requests
// ended must return long before that.
const WELL_BELOW_LIMIT = 8000;

const cases = [
  {
    name: 'a request that succeeds',
    script: `fetch('/answer').then(r => r.text()).then(t => { document.title = t; })`,
    title: 'answered',
  },
  {
    name: 'a request that fails',
    script: `fetch('/broken').catch(() => { document.title = 'failed'; })`,
    title: 'failed',
  },
  {
    name: 'a request whose answer the page never reads',
    script: `fetch('/unread').then(() => { document.title = 'sent'; })`,
    title: 'sent',
  },
  {
    name: 'an event stream that stays open',
    script: `new EventSource('/stream').onmessage = e => { document.title = e.data; }`,
    title: 'streamed',
  },
];

for (const { name, script, title } of cases) {
  test(`click returns after ${name}`, async ({ client, server }) => {
    setServerContent(
      server,
      '/',
      `<button type="button" onclick="${script}">Go</button>`
    );
    server.route('/answer', (_req, res) => {
      // Slow enough that the click itself is over before the answer arrives.
      setTimeout(() => res.end('answered'), 500);
    });
    server.route('/unread', (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end('{}');
    });
    server.route('/broken', (req) => {
      req.socket.destroy();
    });
    server.route('/stream', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: streamed\n\n');
    });
    await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.PREFIX },
    });

    const start = Date.now();
    const result = await client.callTool({
      name: 'browser_click',
      arguments: { selectors: [{ role: 'button', text: 'Go' }] },
    });
    const duration = Date.now() - start;

    expect(result.isError).toBeFalsy();
    expect(duration).toBeLessThan(WELL_BELOW_LIMIT);
    const after = await client.callTool({
      name: 'browser_evaluate',
      arguments: { function: '() => document.title' },
    });
    expect(JSON.stringify(after.content)).toContain(title);
  });
}

test('click waits for a request that the first answer starts', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<title>old</title><button type="button" onclick="fetch('/first').then(r => r.text()).then(() => fetch('/second')).then(r => r.text()).then(t => { document.title = t; })">Go</button>`
  );
  server.route('/first', (_req, res) => {
    setTimeout(() => res.end('first'), 500);
  });
  server.route('/second', (_req, res) => {
    setTimeout(() => res.end('second'), 1500);
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const start = Date.now();
  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ role: 'button', text: 'Go' }] },
  });
  const duration = Date.now() - start;

  expect(duration).toBeLessThan(WELL_BELOW_LIMIT);
  expect(JSON.stringify(result.content)).toContain('- **Page Title:** second');
});

// The new page needs longer than the quiet time after an action without a page
// change. The click must still report the new page, and not the old one.
const SLOW = 2000;

const pageChanges = [
  {
    name: 'a request whose answer changes the page',
    html: `<button type="button" onclick="fetch('/answer').then(r => r.text()).then(() => { location.href = '/next'; })">Go</button>`,
  },
  {
    name: 'a form that gets a redirect',
    html: `<form method="post" action="/login"><button>Go</button></form>`,
  },
];

const newPages = [
  { name: 'a slow answer', pageDelay: SLOW, scriptDelay: 0 },
  { name: 'a slow script', pageDelay: 0, scriptDelay: SLOW },
];

for (const { name: change, html } of pageChanges) {
  for (const { name: page, pageDelay, scriptDelay } of newPages) {
    test(`click reports the new page after ${change}, with ${page}`, async ({
      client,
      server,
    }) => {
      setServerContent(server, '/', `<title>old</title>${html}`);
      server.route('/answer', (_req, res) => {
        setTimeout(() => res.end('answered'), 1000);
      });
      server.route('/login', (_req, res) => {
        setTimeout(() => {
          res.writeHead(302, { location: '/next' });
          res.end();
        }, 1000);
      });
      server.route('/next', (_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<title>loading</title><script src="/next.js"></script>');
        }, pageDelay);
      });
      server.route('/next.js', (_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/javascript' });
          res.end('document.title = "new"');
        }, scriptDelay);
      });
      await client.callTool({
        name: 'browser_navigate',
        arguments: { url: server.PREFIX },
      });

      const result = await client.callTool({
        name: 'browser_click',
        arguments: { selectors: [{ role: 'button', text: 'Go' }] },
      });

      expect(result.isError).toBeFalsy();
      const text = JSON.stringify(result.content);
      expect(text).toContain('/next');
      expect(text).toContain('- **Page Title:** new');
    });
  }
}
