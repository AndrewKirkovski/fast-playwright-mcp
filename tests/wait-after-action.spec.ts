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

// The wait after an action has no fixed time. The old wait cost at least one
// second for each action, so ten actions in a row cannot end before ten seconds.
test('ten clicks in a row pay no fixed wait', async ({ client, server }) => {
  setServerContent(server, '/', '<button type="button">Go</button>');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const start = Date.now();
  const result = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      steps: Array.from({ length: 10 }, () => ({
        tool: 'browser_click',
        arguments: { selectors: [{ css: 'button' }] },
      })),
    },
  });

  expect(result.isError).toBeFalsy();
  expect(Date.now() - start).toBeLessThan(9000);
});

// A change inside the document (pushState, hash) sends a navigation event and
// never a load event. A snapshot that waited for that load stood for five
// seconds.
test('a snapshot after a same-document page change does not wait for a load', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<title>old</title><button type="button" onclick="history.pushState({}, '', '/route'); document.title = 'route'">Go</button>`
  );
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
  await client.callTool({
    name: 'browser_click',
    arguments: {
      selectors: [{ role: 'button', text: 'Go' }],
      expectation: { includeSnapshot: false },
    },
  });

  const start = Date.now();
  const result = await client.callTool({
    name: 'browser_snapshot',
    arguments: {},
  });

  expect(JSON.stringify(result.content)).toContain('- **Page Title:** route');
  expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT / 2);
});

// A request that gets no answer holds the wait to its limit of 15 seconds. The
// answer says that in one line and names what still ran, without the query.
test('a request without an answer ends at the limit and the answer says so', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<button type="button" onclick="fetch('/hang?secret=1')">Go</button>`
  );
  server.route('/hang?secret=1', () => {
    // No answer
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
  expect(text).toContain(
    'the wait after the action ended at its limit of 15 s'
  );
  expect(text).toContain('Still running: GET ');
  expect(text).toContain('/hang');
  expect(text).not.toContain('secret');
});

test('a page that sends requests all the time ends at the limit and names them', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<button type="button" onclick="fetch('/poll'); setInterval(() => fetch('/poll'), 20)">Go</button>`
  );
  server.route('/poll', (_req, res) => {
    setTimeout(() => res.end('ok'), 200);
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
  expect(text).toContain(
    'the wait after the action ended at its limit of 15 s'
  );
  expect(text).toContain('/poll');
});

test('an open WebSocket does not hold the wait', async ({ client, server }) => {
  const { WebSocketServer } = await import('ws');
  const sockets = new WebSocketServer({ noServer: true });
  (
    server as unknown as {
      _server: {
        on: (
          event: string,
          handler: (req: unknown, socket: unknown, head: unknown) => void
        ) => void;
      };
    }
  )._server.on('upgrade', (req, socket, head) => {
    sockets.handleUpgrade(req as never, socket as never, head as never, (ws) =>
      ws.send('hello')
    );
  });
  setServerContent(
    server,
    '/',
    `<title>old</title><button type="button" onclick="const ws = new WebSocket('ws://' + location.host + '/socket'); ws.onmessage = () => { document.title = 'socket'; }">Go</button>`
  );
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const start = Date.now();
  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ role: 'button', text: 'Go' }] },
  });

  expect(result.isError).toBeFalsy();
  expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  expect(JSON.stringify(result.content)).not.toContain('ended at its limit');
  sockets.close();
});

test('a long download does not hold the wait', async ({ client, server }) => {
  setServerContent(
    server,
    '/',
    `<a id="get" href="/file.bin" download>Get</a>`
  );
  server.route('/file.bin', (_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="file.bin"',
    });
    // Starts the download and keeps it open for longer than the limit.
    res.write('x');
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const start = Date.now();
  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#get' }] },
  });

  expect(result.isError).toBeFalsy();
  expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  expect(JSON.stringify(result.content)).not.toContain('ended at its limit');
});

test('a dialog that opens during the wait ends it', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<button type="button" onclick="fetch('/hang'); setTimeout(() => alert('late'), 300)">Go</button>`
  );
  server.route('/hang', () => {
    // No answer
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

  expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  const text = JSON.stringify(result.content);
  expect(text).toContain('dialog with message \\"late\\"');
  expect(text).not.toContain('ended at its limit');
});

// No animation frames: a hidden or covered tab, or an engine that draws
// nothing, does not run requestAnimationFrame. The wait must not hang there.
for (const [name, patch] of [
  [
    'a hidden page',
    `() => { Object.defineProperty(document, 'hidden', { get: () => true }); window.requestAnimationFrame = () => 0; }`,
  ],
  [
    'a page that draws no frames',
    '() => { window.requestAnimationFrame = () => 0; }',
  ],
] as const) {
  test(`click returns on ${name}`, async ({ client, server }) => {
    setServerContent(
      server,
      '/',
      `<title>old</title><button type="button" onclick="document.title = 'clicked'">Go</button>`
    );
    await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.PREFIX },
    });
    await client.callTool({
      name: 'browser_evaluate',
      arguments: { function: patch },
    });

    const first = await client.callTool({
      name: 'browser_click',
      arguments: { selectors: [{ role: 'button', text: 'Go' }] },
    });
    const start = Date.now();
    const second = await client.callTool({
      name: 'browser_click',
      arguments: { selectors: [{ role: 'button', text: 'Go' }] },
    });

    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(JSON.stringify(second.content)).toContain(
      '- **Page Title:** clicked'
    );
    expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  });
}

test('a page that closes during the wait ends it', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<button type="button" onclick="fetch('/hang')">Go</button>`
  );
  server.route('/hang', () => {
    // No answer
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const start = Date.now();
  const click = client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ role: 'button', text: 'Go' }] },
  });
  // The request is on its way once the click has started.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await client.callTool({ name: 'browser_tab_close', arguments: {} });
  const result = await click;

  // The wait ended with the page, long before its limit of 15 seconds.
  expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  expect(JSON.stringify(result.content)).not.toContain('ended at its limit');
});

// A redirect makes a new request. When the last request of the chain fails, or
// the frame goes away, the page change never comes, and nothing may wait for it.
const changesWithoutEnd = [
  {
    name: 'a redirect whose target refuses the connection',
    html: `<button type="button" onclick="document.querySelector('iframe').src = '/to-broken'">Go</button><iframe></iframe>`,
  },
  {
    name: 'a frame that is removed while its page loads',
    html: `<button type="button" onclick="const f = document.querySelector('iframe'); f.src = '/hang'; setTimeout(() => f.remove(), 50)">Go</button><iframe></iframe>`,
  },
  {
    name: 'a frame removed after a redirect to a slow page',
    html: `<button type="button" onclick="const f = document.querySelector('iframe'); f.src = '/to-hang'; setTimeout(() => f.remove(), 300)">Go</button><iframe></iframe>`,
  },
  {
    name: 'a page change that the page stops after a redirect',
    html: `<button type="button" onclick="location.href = '/to-hang'; setTimeout(() => window.stop(), 300)">Go</button>`,
  },
  {
    name: 'a redirect that ends without content',
    html: `<button type="button" onclick="location.href = '/to-nothing'">Go</button>`,
  },
];

for (const { name, html } of changesWithoutEnd) {
  test(`click does not wait for ${name}`, async ({ client, server }) => {
    setServerContent(server, '/', html);
    server.route('/broken', (req) => {
      req.socket.destroy();
    });
    server.route('/hang', () => {
      // Never answers.
    });
    server.route('/nothing', (_req, res) => {
      res.writeHead(204);
      res.end();
    });
    server.redirect('/to-broken', '/broken');
    server.redirect('/to-hang', '/hang');
    server.redirect('/to-nothing', '/nothing');
    await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.PREFIX },
    });

    const start = Date.now();
    const result = await client.callTool({
      name: 'browser_click',
      arguments: { selectors: [{ role: 'button', text: 'Go' }] },
    });

    expect(result.isError).toBeFalsy();
    expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  });
}

// Each answer starts the next request, and each answer is there at once. The
// wait may not end between two of them.
test('click waits for a long chain of fast requests', async ({
  client,
  server,
}) => {
  setServerContent(
    server,
    '/',
    `<button type="button" onclick="(async () => { for (let i = 1; i <= 150; i++) { await (await fetch('/step')).text(); document.title = 'step ' + i; } })()">Go</button>`
  );
  server.route('/step', (_req, res) => {
    res.end('ok');
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const result = await client.callTool({
    name: 'browser_click',
    arguments: {
      selectors: [{ role: 'button', text: 'Go' }],
      expectation: { includeSnapshot: true },
    },
  });

  expect(JSON.stringify(result.content)).toContain('step 150');
});

test('an image that never comes holds a new page only for the load limit', async ({
  client,
  server,
}) => {
  setServerContent(server, '/', '<a href="/next">Go</a>');
  setServerContent(
    server,
    '/next',
    '<title>next page</title><img src="/never.png">'
  );
  server.route('/never.png', () => {
    // No answer
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const start = Date.now();
  const result = await client.callTool({
    name: 'browser_click',
    arguments: {
      selectors: [{ role: 'link', text: 'Go' }],
      expectation: { includeSnapshot: true },
    },
  });

  expect(Date.now() - start).toBeLessThan(WELL_BELOW_LIMIT);
  expect(JSON.stringify(result.content)).toContain('next page');
});

// Each field comes 4.5 seconds after the one before, within the limit of 5
// seconds for an element. The form takes longer than the limit of the wait
// after the action, which counts only from the end of the action.
test('a long form still waits for the request of its last field', async ({
  client,
  server,
}) => {
  test.setTimeout(60_000);
  setServerContent(
    server,
    '/',
    `<script>
      const add = (i) => {
        const input = document.createElement('input');
        input.id = 'f' + i;
        input.oninput = () => {
          if (i < 4) { setTimeout(add, 4500, i + 1); return; }
          fetch('/save').then((r) => r.text()).then((t) => { document.title = t; });
        };
        document.body.append(input);
      };
      addEventListener('load', () => add(0));
    </script>`
  );
  server.route('/save', (_req, res) => {
    setTimeout(() => res.end('form saved'), 700);
  });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  const result = await client.callTool({
    name: 'browser_fill_form',
    arguments: {
      fields: [0, 1, 2, 3, 4].map((i) => ({
        name: `field ${i}`,
        type: 'textbox',
        selectors: [{ css: `#f${i}` }],
        value: 'x',
      })),
      expectation: { includeSnapshot: true },
    },
  });

  const content = JSON.stringify(result.content);
  expect(content).toContain('form saved');
  expect(content).not.toContain('ended at its limit');
});
