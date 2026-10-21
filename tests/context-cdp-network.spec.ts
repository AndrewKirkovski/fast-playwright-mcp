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

/**
 * How the Context behaves when a page refuses a CDP session: the failure paths
 * behind the cache/throttle state, which the browser-driven specs cannot reach
 * because a real Chromium page never refuses one.
 */

import { expect, test } from '@playwright/test';
import type { BrowserContextFactory } from '../src/browser-context-factory.js';
import { resolveConfig } from '../src/config.js';
import { Context } from '../src/context.js';

type CdpSend = { page: string; method: string; params: unknown };

const NO_CDP_SESSION = /CDP session/;
const CHROMIUM_ONLY = /Chromium-only/;

/** A browser context whose pages accept CDP sessions, except those named in
 *  `cdpRefused`. Records every CDP message so tests can assert what each page
 *  was actually told, rather than what the Context believes. */
function createFakeBrowser(
  pageNames: string[],
  cdpRefused: string[] = [],
  engine = 'chromium',
  gatedPages: string[] = []
) {
  const sends: CdpSend[] = [];
  const cdpAttempts: string[] = [];
  const pageListeners: ((page: unknown) => void)[] = [];
  // A gated page hands out its CDP session only when the test says so, which is
  // how a push can still be in flight while another page's failure is handled.
  const gates = new Map<string, { wait: Promise<void>; open: () => void }>();
  for (const name of gatedPages) {
    let open = () => {
      // replaced below
    };
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    gates.set(name, { wait, open });
  }

  const makePage = (name: string) => {
    const page = {
      name,
      on: () => page,
      mainFrame: () => ({}),
      setDefaultNavigationTimeout: () => {
        // no-op
      },
      setDefaultTimeout: () => {
        // no-op
      },
      url: () => `https://example.test/${name}`,
      context: () => browserContext,
    };
    return page;
  };

  const pages = pageNames.map(makePage);

  const browserContext = {
    pages: () => pages,
    on: (event: string, handler: (page: unknown) => void) => {
      if (event === 'page') {
        pageListeners.push(handler);
      }
    },
    browser: () => ({ browserType: () => ({ name: () => engine }) }),
    route: () => Promise.resolve(),
    unroute: () => Promise.resolve(),
    setOffline: () => Promise.resolve(),
    setExtraHTTPHeaders: () => Promise.resolve(),
    newCDPSession: async (page: { name: string }) => {
      cdpAttempts.push(page.name);
      await gates.get(page.name)?.wait;
      if (cdpRefused.includes(page.name)) {
        throw new Error(`no CDP for ${page.name}`);
      }
      return {
        send: (method: string, params: unknown) => {
          sends.push({ page: page.name, method, params });
          return Promise.resolve();
        },
      };
    },
  };

  const openGate = (name: string) => gates.get(name)?.open();
  return { browserContext, sends, cdpAttempts, openGate };
}

function createContext(
  pageNames: string[],
  options: {
    cdpRefused?: string[];
    cacheEnabled?: boolean;
    engine?: string;
    gated?: string[];
  } = {}
) {
  const { browserContext, sends, cdpAttempts, openGate } = createFakeBrowser(
    pageNames,
    options.cdpRefused,
    options.engine,
    options.gated
  );
  const factory: BrowserContextFactory = {
    name: 'isolated',
    description: 'fake',
    createContext: () =>
      Promise.resolve({
        browserContext: browserContext as never,
        close: () => Promise.resolve(),
      }),
  };
  const context = new Context({
    tools: [],
    config: resolveConfig({
      network: { cacheEnabled: options.cacheEnabled ?? false },
    }),
    browserContextFactory: factory,
    sessionLog: undefined,
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  return { context, sends, cdpAttempts, openGate };
}

/** Cache-disabled messages a given page received, newest last. */
function cacheSendsFor(sends: CdpSend[], page: string): boolean[] {
  return sends
    .filter((s) => s.page === page && s.method === 'Network.setCacheDisabled')
    .map((s) => (s.params as { cacheDisabled: boolean }).cacheDisabled);
}

function throttleSendsFor(sends: CdpSend[], page: string): number[] {
  return sends
    .filter(
      (s) => s.page === page && s.method === 'Network.emulateNetworkConditions'
    )
    .map((s) => (s.params as { latency: number }).latency);
}

test('a page that refuses CDP does not stop the session from using it', async () => {
  const { context, sends, cdpAttempts } = createContext(['a'], {
    cdpRefused: ['a'],
  });

  // The cache default is ambient upkeep, so a refusal is logged, not thrown.
  await expect(context.ensureTab()).resolves.toBeTruthy();
  // The page really was asked for a CDP session and refused it. Without this
  // the empty list below would also hold for a Context that never tried.
  expect(cdpAttempts).toContain('a');
  expect(cacheSendsFor(sends, 'a')).toEqual([]);

  await context.dispose();
});

test('a refused push rolls the session state back instead of reporting it', async () => {
  const { context } = createContext(['a'], {
    cdpRefused: ['a'],
    cacheEnabled: true,
  });
  await context.ensureTab();
  expect(context.isCacheEnabled()).toBe(true);

  await expect(context.setCacheEnabled(false)).rejects.toThrow(NO_CDP_SESSION);
  // Nothing accepted the change, so the session must not claim it happened.
  expect(context.isCacheEnabled()).toBe(true);

  await context.dispose();
});

test('a page that accepted a rolled-back state is corrected, not left holding it', async () => {
  // Page b refuses, so the tool call fails and the session reverts to "cache
  // enabled" — but page a already turned its cache off and must not keep it off.
  const { context, sends } = createContext(['a', 'b'], {
    cdpRefused: ['b'],
    cacheEnabled: true,
  });
  await context.ensureTab();

  await expect(context.setCacheEnabled(false)).rejects.toThrow(NO_CDP_SESSION);
  expect(cacheSendsFor(sends, 'a')).toEqual([true]);

  await context.ensureTab();
  expect(cacheSendsFor(sends, 'a')).toEqual([true, false]);

  await context.dispose();
});

test('reset retries a page whose earlier push was refused', async () => {
  const { context, sends, cdpAttempts } = createContext(['a'], {
    cdpRefused: ['a'],
  });
  await context.ensureTab();
  expect(sends).toEqual([]);

  // Ambient re-application gives up on a page that refused once...
  const afterGivingUp = cdpAttempts.length;
  await context.ensureTab();
  expect(cdpAttempts.length).toBe(afterGivingUp);

  // ...but a reset is the "fix my network state" tool, so it tries again and
  // reports that the browser would not take it.
  await expect(context.resetNetwork()).resolves.toBe(false);
  expect(cdpAttempts.length).toBeGreaterThan(afterGivingUp);

  await context.dispose();
});

test('reset clears a throttle that is still live on a page', async () => {
  const { context, sends } = createContext(['a'], { cacheEnabled: true });
  await context.ensureTab();

  await context.setNetworkConditions({
    downloadThroughput: 1000,
    uploadThroughput: 1000,
    latency: 500,
  });
  expect(throttleSendsFor(sends, 'a')).toEqual([500]);

  // With caching enabled the reset state is inert, but the page already accepted
  // a throttle, so the Context still holds a record for it and pushes the inert
  // state to clear it. (`force` is for a page that refused earlier, which the
  // test above covers.)
  await expect(context.resetNetwork()).resolves.toBe(true);
  expect(throttleSendsFor(sends, 'a')).toEqual([500, 0]);

  await context.dispose();
});

test('an unchanged state is not re-sent to a page that already holds it', async () => {
  const { context, sends } = createContext(['a']);
  await context.ensureTab();
  // Context setup and the first tool both push, and neither can see the other in
  // flight; what matters is that the state settles and stops being re-sent.
  const afterFirst = cacheSendsFor(sends, 'a').length;
  expect(afterFirst).toBeGreaterThan(0);

  await context.ensureTab();
  await context.ensureTab();
  expect(cacheSendsFor(sends, 'a').length).toBe(afterFirst);

  await context.dispose();
});

test('a page is sent the state that was recorded for it, not a later one', async () => {
  // Page b fails fast and rolls the session back to "cache enabled" while page a
  // is still opening its CDP session. Page a must receive — and be recorded as
  // holding — the state that was current when its push began, or the record
  // would describe something the page never got and the next matching push
  // would be skipped as a duplicate.
  const { context, sends, openGate } = createContext(['a', 'b'], {
    cdpRefused: ['b'],
    cacheEnabled: true,
    gated: ['a'],
  });
  await context.ensureTab();

  const call = context.setCacheEnabled(false);
  await expect(call).rejects.toThrow(NO_CDP_SESSION);
  expect(context.isCacheEnabled()).toBe(true);

  openGate('a');
  await expect.poll(() => cacheSendsFor(sends, 'a').length).toBeGreaterThan(0);
  expect(cacheSendsFor(sends, 'a')).toEqual([true]);

  // And the record has to describe that same push, or this correcting one would
  // look like a duplicate and be skipped.
  await context.ensureTab();
  expect(cacheSendsFor(sends, 'a')).toEqual([true, false]);

  await context.dispose();
});

test('cache and throttle control is refused on a non-Chromium context', async () => {
  // The engine behind the context wins over the configured name, which is how a
  // caller-supplied context reaches this path with the tools registered.
  const { context } = createContext(['a'], {
    cacheEnabled: true,
    engine: 'firefox',
  });
  await context.ensureTab();

  await expect(context.setCacheEnabled(false)).rejects.toThrow(CHROMIUM_ONLY);
  expect(context.isCacheEnabled()).toBe(true);

  await context.dispose();
});
