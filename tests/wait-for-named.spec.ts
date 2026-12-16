import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test } from './fixtures';
import { setServerContent } from './test-helpers';

test.skip(({ mcpMode }) => mcpMode, 'MCP mode only');

// A timer of the page sends no signal, so the end of an action cannot know it.
// The caller names what to wait for with `expectation.waitFor`.
const DELAY = 1500;
// Longer than a click takes, also on a loaded machine.
const LONG_DELAY = 4000;

const text = (result: { content?: unknown }) => JSON.stringify(result.content);

async function open(
  client: Client,
  server: Parameters<typeof setServerContent>[0],
  html: string
) {
  setServerContent(server, '/', `<title>start</title>${html}`);
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
}

const click = (client: Client, waitFor?: string) =>
  client.callTool({
    name: 'browser_click',
    arguments: {
      selectors: [{ role: 'button', text: 'Go' }],
      expectation: waitFor ? { waitFor } : {},
    },
  });

test('without a name, a late effect is not in the answer of the click', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<button type="button" onclick="setTimeout(() => { document.body.append('Saved'); }, ${LONG_DELAY})">Go</button>`
  );

  const result = await click(client);

  expect(result.isError).toBeFalsy();
  expect(text(result)).not.toContain('Saved');
});

test('waitFor text waits for the text', async ({ client, server }) => {
  await open(
    client,
    server,
    `<button type="button" onclick="setTimeout(() => { document.body.append('Saved'); }, ${DELAY})">Go</button>`
  );

  const result = await click(client, 'text:Saved');

  expect(result.isError).toBeFalsy();
  expect(text(result)).toContain('Saved');
  expect(text(result)).not.toContain('Note:');
});

test('waitFor textGone waits for the text to go', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<p id="busy">Loading</p><button type="button" onclick="setTimeout(() => { document.getElementById('busy').remove(); }, ${DELAY})">Go</button>`
  );

  const result = await click(client, 'textGone:Loading');

  expect(result.isError).toBeFalsy();
  expect(text(result)).not.toContain('Loading');
});

test('waitFor element waits for an element', async ({ client, server }) => {
  await open(
    client,
    server,
    `<button type="button" onclick="setTimeout(() => { const d = document.createElement('div'); d.id = 'done'; d.textContent = 'finished'; document.body.append(d); }, ${DELAY})">Go</button>`
  );

  const result = await click(client, 'element:#done');

  expect(result.isError).toBeFalsy();
  expect(text(result)).toContain('finished');
});

test('waitFor url waits for the address', async ({ client, server }) => {
  await open(
    client,
    server,
    `<button type="button" onclick="setTimeout(() => { history.pushState({}, '', '/done'); }, ${DELAY})">Go</button>`
  );

  const result = await click(client, 'url:/done');

  expect(result.isError).toBeFalsy();
  expect(text(result)).toContain('/done');
});

test('a late dialog that is not named shows in the next answer', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<button type="button" onclick="setTimeout(() => alert('Late'), ${LONG_DELAY})">Go</button>`
  );

  const first = await click(client);
  expect(text(first)).not.toContain('dialog with message');

  // The page timer fires after the click returned.
  await expect
    .poll(
      async () =>
        text(
          await client.callTool({
            name: 'browser_snapshot',
            arguments: {},
          })
        ),
      { timeout: 15_000, intervals: [500] }
    )
    .toContain('dialog with message \\"Late\\"');
});

test('an unmet waitFor adds one line and the answer goes on', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<button type="button" onclick="document.title = 'clicked'">Go</button>`
  );

  const result = await click(client, 'text:never there');

  expect(result.isError).toBeFalsy();
  const answer = text(result);
  expect(answer).toContain(
    'waitFor \\"text:never there\\" did not hold within its limit of 15 s'
  );
  expect(answer).toContain('- **Page Title:** clicked');
});

test('a bad waitFor fails before the action', async ({ client, server }) => {
  await open(
    client,
    server,
    `<button type="button" onclick="document.title = 'clicked'">Go</button>`
  );

  const result = await click(client, 'soon');

  expect(result.isError).toBeTruthy();
  expect(text(result)).toContain('Invalid waitFor');
  const title = await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: '() => document.title' },
  });
  expect(text(title)).toContain('start');
});

test('browser_wait_for takes expectation.waitFor', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<script>setTimeout(() => { document.body.append('Ready'); }, ${DELAY})</script>`
  );

  const result = await client.callTool({
    name: 'browser_wait_for',
    arguments: { expectation: { waitFor: 'text:Ready' } },
  });

  expect(result.isError).toBeFalsy();
  expect(text(result)).toContain('Waited for text:Ready');
});

test('a step of browser_batch_execute takes waitFor', async ({
  client,
  server,
}) => {
  await open(
    client,
    server,
    `<button type="button" onclick="setTimeout(() => { document.body.append('Saved'); }, ${DELAY})">Go</button>`
  );

  const result = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      steps: [
        {
          tool: 'browser_click',
          arguments: { selectors: [{ role: 'button', text: 'Go' }] },
          expectation: { includeSnapshot: true, waitFor: 'text:Saved' },
        },
      ],
    },
  });

  expect(result.isError).toBeFalsy();
  expect(text(result)).toContain('Saved');
});
