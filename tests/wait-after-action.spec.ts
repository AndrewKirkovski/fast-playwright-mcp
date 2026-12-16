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
