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

import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';

import { expect, test } from './fixtures.js';

const EXITED_WITHOUT_ENDPOINT = /exited without opening a CDP endpoint/;

// Where a real Chrome would open its port after handing off: well after the
// process we started has exited, well inside the grace period.
const SHARED_BROWSER_DELAY_MS = 1500;

// Same approach as `freePort` in config.spec.ts: outside Linux's ephemeral
// range, so a port released after the check is not handed to another test.
let nextProbePort = 25_000 + (process.pid % 5000);

/** A port nothing is listening on. */
async function freePort(attemptsLeft = 50): Promise<number> {
  if (attemptsLeft <= 0) {
    throw new Error('no free port found');
  }
  const candidate = nextProbePort++;
  const isFree = await new Promise<boolean>((resolve) => {
    const server = createNetServer();
    server.once('error', () => resolve(false));
    server.listen(candidate, '127.0.0.1', () =>
      server.close(() => resolve(true))
    );
  });
  return isFree ? candidate : await freePort(attemptsLeft - 1);
}

/** Answers like a browser's DevTools endpoint, which is all the caller reads. */
function createFakeBrowserServer(): Server {
  return createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Fake/1.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

/** Safe to call on a server that never started listening. */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

// Node refuses `--remote-debugging-port` as a bad option and exits at once,
// which is what a second Chrome does when it hands off to the first. Both
// servers saw the port closed and both spawned a browser, so one of those
// browsers is gone before the other has opened the port.
test.describe('cdp-launch startup when the spawned process hands off and exits', () => {
  test('waits for the browser that took over instead of giving up', async () => {
    const { ensureCdpBrowser } = await import('../lib/cdp-launch.js');
    const port = await freePort();
    const sharedBrowser = createFakeBrowserServer();
    const opening = setTimeout(
      () => sharedBrowser.listen(port, '127.0.0.1'),
      SHARED_BROWSER_DELAY_MS
    );

    try {
      await expect(
        ensureCdpBrowser({
          executablePath: process.execPath,
          port,
          userDataDir: '/tmp/unused',
        })
      ).resolves.toBe(`http://127.0.0.1:${port}`);
    } finally {
      clearTimeout(opening);
      await closeServer(sharedBrowser);
    }
  });

  test('fails once the grace period ends with the port still closed', async () => {
    const { ensureCdpBrowser, HANDOFF_GRACE_MS } = await import(
      '../lib/cdp-launch.js'
    );
    const startupTimeoutMs = HANDOFF_GRACE_MS + 3000;
    const started = Date.now();

    await expect(
      ensureCdpBrowser({
        executablePath: process.execPath,
        port: await freePort(),
        userDataDir: '/tmp/unused',
        startupTimeoutMs,
      })
    ).rejects.toThrow(EXITED_WITHOUT_ENDPOINT);

    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(HANDOFF_GRACE_MS);
    expect(elapsed).toBeLessThanOrEqual(startupTimeoutMs);
  });

  test('does not wait past the startup timeout', async () => {
    const { ensureCdpBrowser, HANDOFF_GRACE_MS } = await import(
      '../lib/cdp-launch.js'
    );
    const started = Date.now();

    await expect(
      ensureCdpBrowser({
        executablePath: process.execPath,
        port: await freePort(),
        userDataDir: '/tmp/unused',
        startupTimeoutMs: HANDOFF_GRACE_MS / 2,
      })
    ).rejects.toThrow(EXITED_WITHOUT_ENDPOINT);

    expect(Date.now() - started).toBeLessThan(HANDOFF_GRACE_MS);
  });
});
