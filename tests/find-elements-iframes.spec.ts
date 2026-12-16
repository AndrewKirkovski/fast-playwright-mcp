/**
 * browser_find_elements: frame search with diveInIframes
 */

import { expect, test } from './fixtures.js';

const SELECTOR_LINE = /Selector: (.+)/;
const FRAME_A = `<button id='go' data-act='save'>Save in A</button>`;
const FRAME_B = `<button id='go' data-act='save'>Save in B</button>`;

function pageWithFrames(top: string): string {
  return `data:text/html,${top}<iframe name="frame-a" src="data:text/html,${FRAME_A}"></iframe><iframe name="frame-b" src="data:text/html,${FRAME_B}"></iframe>`;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] })
    .content;
  return (content ?? []).map((part) => part.text ?? '').join('\n');
}

type Client = {
  callTool(request: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<unknown>;
};

async function open(client: Client, url: string) {
  await client.callTool({ name: 'browser_navigate', arguments: { url } });
}

test('find_elements - frames are not searched by default', async ({
  client,
}) => {
  await open(client, pageWithFrames('<h1>Top</h1>'));
  const result = await client.callTool({
    name: 'browser_find_elements',
    arguments: { searchCriteria: { text: 'Save in A' } },
  });
  expect(textOf(result)).toContain('No elements found');
});

test('find_elements - diveInIframes finds an element in a frame and names the frame', async ({
  client,
}) => {
  await open(client, pageWithFrames('<h1>Top</h1>'));
  const result = await client.callTool({
    name: 'browser_find_elements',
    arguments: {
      searchCriteria: { text: 'Save in A' },
      diveInIframes: true,
    },
  });
  const text = textOf(result);
  expect(text).toContain('Found 1 elements');
  expect(text).toContain('in frame "frame-a"');
  expect(text).toContain('Set diveInIframes to true');
});

test('find_elements - the same selector in two frames gives two results', async ({
  client,
}) => {
  await open(client, pageWithFrames('<h1>Top</h1>'));
  const result = await client.callTool({
    name: 'browser_find_elements',
    arguments: {
      searchCriteria: { attributes: { 'data-act': 'save' } },
      diveInIframes: true,
    },
  });
  const text = textOf(result);
  expect(text).toContain('Found 2 elements');
  expect(text).toContain('in frame "frame-a"');
  expect(text).toContain('in frame "frame-b"');
});

test('find_elements - a match in the top document comes first', async ({
  client,
}) => {
  await open(
    client,
    pageWithFrames(`<button data-act='save'>Save on top</button>`)
  );
  const result = await client.callTool({
    name: 'browser_find_elements',
    arguments: {
      searchCriteria: { attributes: { 'data-act': 'save' } },
      diveInIframes: true,
    },
  });
  const text = textOf(result);
  expect(text).toContain('Found 3 elements');
  const first = text.split('2. Ref:')[0];
  expect(first).not.toContain('in frame');
});

test('find_elements - a found selector works in a click with diveInIframes', async ({
  client,
}) => {
  await open(client, pageWithFrames('<h1>Top</h1>'));
  const found = await client.callTool({
    name: 'browser_find_elements',
    arguments: {
      searchCriteria: { text: 'Save in A' },
      diveInIframes: true,
    },
  });
  const selector = SELECTOR_LINE.exec(textOf(found))?.[1]?.trim();
  expect(selector).toBeTruthy();
  const click = await client.callTool({
    name: 'browser_click',
    arguments: { selectors: [{ css: selector }], diveInIframes: true },
  });
  expect((click as { isError?: boolean }).isError).not.toBe(true);
});

test('find_elements - role search also looks in frames', async ({ client }) => {
  await open(client, pageWithFrames('<h1>Top</h1>'));
  const result = await client.callTool({
    name: 'browser_find_elements',
    arguments: { searchCriteria: { role: 'button' }, diveInIframes: true },
  });
  expect(textOf(result)).toContain('Found 2 elements');
});
