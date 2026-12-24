import { expect, test } from './fixtures';
import { setServerContent } from './test-helpers';

test.skip(({ mcpMode }) => mcpMode, 'MCP mode only');

// An action waits for its element, as Playwright does, up to the action limit
// of 5 seconds. The pages here add their element 1 to 1.5 seconds late, long
// enough that a single look cannot find it and short enough to stay far below
// the limit on a loaded machine.
const LATE = 1200;

const lateButton = (id: string, delay = LATE) =>
  `<script>setTimeout(() => { const b = document.createElement('button'); b.id = '${id}'; b.textContent = '${id}'; b.onclick = () => { document.title = 'clicked ${id}'; }; document.body.append(b); }, ${delay})</script>`;

const text = (result: { content?: unknown }) => JSON.stringify(result.content);

async function open(
  client: Parameters<Parameters<typeof test>[2]>[0]['client'],
  server: Parameters<Parameters<typeof test>[2]>[0]['server'],
  html: string
) {
  setServerContent(server, '/', `<title>start</title>${html}`);
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
}

const title = async (
  client: Parameters<Parameters<typeof test>[2]>[0]['client']
) =>
  text(
    await client.callTool({
      name: 'browser_evaluate',
      arguments: { function: '() => document.title' },
    })
  );

test('click waits for an element that appears late', async ({
  client,
  server,
}) => {
  await open(client, server, lateButton('late'));

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#late' }] },
  });

  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('clicked late');
});

for (const [name, selector] of [
  ['role and text', { role: 'button', text: 'late' }],
  ['text', { text: 'late' }],
] as const) {
  test(`click waits for an element found by ${name}`, async ({
    client,
    server,
  }) => {
    await open(client, server, lateButton('late'));

    const result = await client.callTool({
      name: 'browser_click',
      arguments: { selectors: [selector] },
    });

    expect(result.isError).toBeFalsy();
    expect(await title(client)).toContain('clicked late');
  });
}

test('click takes the alternative selector that appears', async ({
  client,
  server,
}) => {
  await open(client, server, lateButton('second'));

  const result = await client.callTool({
    name: 'browser_click',
    arguments: {
      selectors: [
        { css: '#never' },
        { css: '#second' },
        { css: '#also-never' },
      ],
    },
  });

  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('clicked second');
});

test('click does not wait when an alternative selector is already there', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `${lateButton('first', 3000)}<button id="now" onclick="document.title = 'clicked now'">now</button>`
  );

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#first' }, { css: '#now' }] },
  });

  // The page has not added '#first' yet, so '#now' decides at once.
  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('clicked now');
});

test('a ref that is not there fails without a wait', async ({
  client,
  server,
}) => {
  await open(client, server, '<button>here</button>');

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ ref: 'e99' }] },
  });

  // A ref names an element of the last snapshot. Waiting cannot make it appear.
  expect(result.isError).toBeTruthy();
  expect(text(result)).toContain('Ref e99 not found');
  expect(text(result)).not.toContain('Waited');
});

test('an invalid selector fails at once', async ({ client, server }) => {
  await open(client, server, '<button>here</button>');

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: 'button[' }] },
  });

  expect(result.isError).toBeTruthy();
  expect(text(result)).not.toContain('Waited');
});

test('an element that never comes ends at the action limit and says so', async ({
  client,
  server,
}) => {
  await open(client, server, '<button>here</button>');

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#never' }] },
  });

  expect(result.isError).toBeTruthy();
  expect(text(result)).toContain('No elements found matching CSS selector');
  expect(text(result)).toContain('Waited 5 s for it, the limit for an element');
});

test('an ambiguous selector fails at once with its candidates', async ({
  client,
  server,
}) => {
  await open(client, server, '<button>one</button><button>two</button>');

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ role: 'button' }] },
  });

  expect(result.isError).toBeTruthy();
  expect(text(result)).toContain('Multiple elements');
  expect(text(result)).not.toContain('Waited');
});

test('browser_type waits for its element', async ({ client, server }) => {
  await open(
    client,
    server,
    `<script>setTimeout(() => { const i = document.createElement('input'); i.id = 'name'; i.oninput = () => { document.title = i.value; }; document.body.append(i); }, ${LATE})</script>`
  );

  const result = await client.callTool({
    name: 'browser_type',
    arguments: { selectors: [{ css: '#name' }], text: 'typed' },
  });

  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('typed');
});

test('browser_evaluate on an element waits for it', async ({
  client,
  server,
}) => {
  await open(client, server, lateButton('late'));

  const result = await client.callTool({
    name: 'browser_evaluate',
    arguments: {
      function: '(element) => element.id',
      selectors: [{ css: '#late' }],
    },
  });

  expect(result.isError).toBeFalsy();
  expect(text(result)).toContain('late');
});

test('an element screenshot waits for its element', async ({
  client,
  server,
}) => {
  await open(client, server, lateButton('late'));

  const result = await client.callTool({
    name: 'browser_take_screenshot',
    arguments: { selectors: [{ css: '#late' }], element: 'late button' },
  });

  expect(result.isError).toBeFalsy();
});

const IFRAME_BUTTON = `<button id="inner" onclick="parent.document.title = 'clicked inner'">inner</button>`;

test('diveInIframes: the element appears late in an iframe that is there', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<iframe id="f" srcdoc="${lateButton('inner').replaceAll('"', '&quot;').replace("document.title = 'clicked inner'", "parent.document.title = 'clicked inner'")}"></iframe>`
  );

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#inner' }], diveInIframes: true },
  });

  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('clicked');
});

test('diveInIframes: the iframe itself appears late', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<script>setTimeout(() => { const f = document.createElement('iframe'); f.srcdoc = ${JSON.stringify(IFRAME_BUTTON)}; document.body.append(f); }, ${LATE})</script>`
  );

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#inner' }], diveInIframes: true },
  });

  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('clicked inner');
});

test('diveInIframes: the iframe reloads and the element comes with the new page', async ({
  client,
  server,
}) => {
  server.route('/inner-new', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(IFRAME_BUTTON);
  });
  await open(
    client,
    server,
    `<iframe id="f" src="about:blank"></iframe><script>setTimeout(() => { document.getElementById('f').src = '/inner-new'; }, ${LATE})</script>`
  );

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#inner' }], diveInIframes: true },
  });

  expect(result.isError).toBeFalsy();
  expect(await title(client)).toContain('clicked inner');
});

test('without diveInIframes an element in an iframe is not waited for', async ({
  client,
  server,
}) => {
  const srcdoc = IFRAME_BUTTON.replaceAll('"', '&quot;');
  await open(client, server, `<iframe srcdoc="${srcdoc}"></iframe>`);

  const result = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: '#inner' }] },
  });

  // The top document never gets it. The wait ends at the limit, as before.
  expect(result.isError).toBeTruthy();
  expect(text(result)).toContain('No elements found matching CSS selector');
});

// Reading tools report what is on the page now. A missing element is an answer,
// not a delay.
test('reading tools do not wait for an element', async ({
  startClient,
  server,
}) => {
  const { client } = await startClient({ args: ['--caps=testing'] });
  await open(client, server, '<button>here</button>');

  const [verify, inspect] = await Promise.all([
    client.callTool({
      name: 'browser_verify_element_visible',
      arguments: { selectors: [{ css: '#never' }] },
    }),
    client.callTool({
      name: 'browser_inspect_html',
      arguments: {
        selectors: [{ css: '#never' }],
        expectation: { includeSnapshot: false },
      },
    }),
  ]);

  expect(verify.isError).toBeTruthy();
  expect(text(verify)).toContain('No elements found matching CSS selector');
  expect(text(verify)).not.toContain('Waited');
  expect(text(inspect)).not.toContain('Waited');
});
