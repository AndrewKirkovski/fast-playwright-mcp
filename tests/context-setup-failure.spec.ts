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
 * What the Context does with a browser it has launched when a later setup step
 * throws. The factory has already started the browser and claimed its profile by
 * then, and the close handle it returned is the only way to give them back.
 */

import type { Config } from '../config.js';
import type { BrowserContextFactory } from '../src/browser-context-factory.js';
import { resolveConfig } from '../src/config.js';
import { Context } from '../src/context.js';
import { expect, test } from './fixtures.js';

const PROFILE = 'C:\\profiles\\mcp-workspace--2';
const NOTICE = 'The default browser profile is in use by another server.';

type SetupStep = 'route' | 'tracing';

/** A setup step that runs after the factory has launched the browser, with the
 *  config that makes the Context take it. */
type FailingStep = { step: SetupStep; config: Config };

const ROUTE_STEP: FailingStep = {
  step: 'route',
  config: { network: { allowedOrigins: ['example.test'] } },
};
const TRACING_STEP: FailingStep = {
  step: 'tracing',
  config: { saveTrace: true },
};

type LaunchedBrowser = {
  browserContext: ReturnType<typeof createFakeBrowserContext>;
  closeCalls: number;
};

type FakeRoute = { pattern: string; handler: unknown };

/** A browser context with one live page. `failure` makes the chosen setup step
 *  reject; the other steps succeed. The route step lets `routeFailsAfter` routes
 *  through before it fails. It keeps the routes that are registered and every
 *  offline call, so a test can see what setup left on the context. */
function createFakeBrowserContext(
  step: SetupStep,
  failure: Error | undefined,
  routeFailsAfter = 0
) {
  const registered: FakeRoute[] = [];
  const offlineCalls: boolean[] = [];
  const page = {
    on: () => page,
    mainFrame: () => ({}),
    setDefaultNavigationTimeout: () => {
      // no-op
    },
    setDefaultTimeout: () => {
      // no-op
    },
    url: () => 'https://example.test/',
    context: () => browserContext,
  };
  const failIf = (failing: SetupStep) =>
    step === failing && failure ? Promise.reject(failure) : Promise.resolve();
  const browserContext = {
    pages: () => [page],
    on: () => {
      // no-op
    },
    // A non-Chromium engine keeps the Context off the CDP calls this fake does
    // not implement.
    browser: () => ({ browserType: () => ({ name: () => 'webkit' }) }),
    route: (pattern: string, handler: unknown) => {
      if (step === 'route' && failure && registered.length >= routeFailsAfter) {
        return Promise.reject(failure);
      }
      // A route is in place from the call, but the call settles a moment later,
      // as it does for a real browser; a failure settles at once.
      registered.push({ pattern, handler });
      return new Promise<void>((resolve) => setTimeout(resolve, 5));
    },
    unroute: (pattern: string, handler: unknown) => {
      const index = registered.findIndex(
        (route) => route.pattern === pattern && route.handler === handler
      );
      if (index >= 0) {
        registered.splice(index, 1);
      }
      return Promise.resolve();
    },
    setOffline: (offline: boolean) => {
      offlineCalls.push(offline);
      return Promise.resolve();
    },
    tracing: {
      start: () => failIf('tracing'),
      stop: () => Promise.resolve(),
    },
    registered,
    offlineCalls,
  };
  return browserContext;
}

/** A Context over a factory whose first browser fails the chosen setup step
 *  (unless `setupFails` is off, or `failingLaunch` names a later browser); the
 *  other browsers set up cleanly. Every browser the factory hands out is
 *  recorded with the number of times its close handle ran, and so is the
 *  profile the Context asked for each time. */
function createContextWithFakeBrowsers(
  { step, config }: FailingStep,
  {
    closeFailure,
    setupFails = true,
    factoryName = 'persistent',
    failingLaunch = 0,
    routeFailsAfter = 0,
  }: {
    closeFailure?: Error;
    setupFails?: boolean;
    factoryName?: string;
    failingLaunch?: number;
    routeFailsAfter?: number;
  } = {}
) {
  const setupFailure = new Error(`${step} failed`);
  const launched: LaunchedBrowser[] = [];
  const requestedProfiles: (string | undefined)[] = [];
  const factory: BrowserContextFactory = {
    name: factoryName,
    description: 'fake',
    createContext: (clientInfo) => {
      requestedProfiles.push(clientInfo.preferredUserDataDir);
      const isFirst = launched.length === 0;
      const fails = setupFails && launched.length === failingLaunch;
      const browser: LaunchedBrowser = {
        browserContext: createFakeBrowserContext(
          step,
          fails ? setupFailure : undefined,
          routeFailsAfter
        ),
        closeCalls: 0,
      };
      launched.push(browser);
      return Promise.resolve({
        browserContext: browser.browserContext as never,
        close: () => {
          browser.closeCalls += 1;
          return isFirst && closeFailure
            ? Promise.reject(closeFailure)
            : Promise.resolve();
        },
        notice: NOTICE,
        userDataDir: PROFILE,
      });
    },
  };
  const context = new Context({
    tools: [],
    config: resolveConfig(config),
    browserContextFactory: factory,
    sessionLog: undefined,
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  return { context, setupFailure, launched, requestedProfiles };
}

function closeCounts(launched: LaunchedBrowser[]): number[] {
  return launched.map((browser) => browser.closeCalls);
}

for (const failingStep of [ROUTE_STEP, TRACING_STEP]) {
  test(`a failed ${failingStep.step} step closes the browser and a retry starts clean`, async () => {
    const { context, setupFailure, launched, requestedProfiles } =
      createContextWithFakeBrowsers(failingStep);

    await expect(context.ensureBrowserContext()).rejects.toBe(setupFailure);
    expect(closeCounts(launched)).toEqual([1]);
    // The attempt never became the session's browser, so it left no tab, no
    // notice for a profile move the client was never told about, and no profile
    // for the retry to insist on.
    expect(context.tabs()).toEqual([]);
    expect(context.currentTab()).toBeUndefined();
    expect(context.takeNotices()).toEqual([]);

    const browserContext = await context.ensureBrowserContext();
    expect(launched).toHaveLength(2);
    expect(browserContext).toBe(launched.at(1)?.browserContext);
    expect(requestedProfiles).toEqual([undefined, undefined]);
    expect(context.tabs()).toHaveLength(1);
    expect(context.takeNotices()).toEqual([NOTICE]);
    expect(closeCounts(launched)).toEqual([1, 0]);

    await context.dispose();
    expect(closeCounts(launched)).toEqual([1, 1]);
  });
}

test('an error from closing the failed browser does not hide the setup error', async () => {
  const closeFailure = new Error('close failed');
  const { context, setupFailure, launched } = createContextWithFakeBrowsers(
    TRACING_STEP,
    { closeFailure }
  );

  const error = await context.ensureBrowserContext().catch((e: unknown) => e);
  expect(error).toBe(setupFailure);
  expect(closeCounts(launched)).toEqual([1]);

  // The retry still gets a fresh browser.
  await context.ensureBrowserContext();
  expect(launched).toHaveLength(2);

  await context.dispose();
});

test('a context supplied by the caller is not closed when setup fails', async () => {
  // createConnection's context getter hands over a context the embedder owns,
  // possibly one it shares or has already started tracing on. A setup error
  // must not destroy it; the error still reaches the caller unchanged.
  const { context, setupFailure, launched } = createContextWithFakeBrowsers(
    TRACING_STEP,
    { factoryName: 'custom' }
  );

  await expect(context.ensureBrowserContext()).rejects.toBe(setupFailure);
  expect(closeCounts(launched)).toEqual([0]);
  expect(context.tabs()).toEqual([]);
});

test('a caller-supplied context gets back the routes that setup added before it failed', async () => {
  // The origin filter puts a block-everything route on first and then one route
  // per allowed origin. If the second step fails and the first stays, every
  // request from the caller's own context is blocked from then on.
  const { context, setupFailure, launched } = createContextWithFakeBrowsers(
    ROUTE_STEP,
    { factoryName: 'custom', routeFailsAfter: 1 }
  );

  await expect(context.ensureBrowserContext()).rejects.toBe(setupFailure);
  expect(launched.at(0)?.browserContext.registered).toEqual([]);
  expect(closeCounts(launched)).toEqual([0]);
});

test('a caller-supplied context gets back the user routes and offline state that setup re-applied', async () => {
  // Routes and offline mode survive a tab-close and lazy recreate, because the
  // Context re-applies them to the new browser context. If that setup then
  // fails, the caller's context must not be left offline or holding the routes.
  const { context, setupFailure, launched } = createContextWithFakeBrowsers(
    TRACING_STEP,
    { factoryName: 'custom', failingLaunch: 1 }
  );
  await context.ensureBrowserContext();
  await context.addRoute({
    pattern: '**/api/**',
    handler: () => Promise.resolve(),
  });
  await context.setOffline(true);
  await context.closeBrowserContext();

  await expect(context.ensureBrowserContext()).rejects.toBe(setupFailure);
  const second = launched.at(1)?.browserContext;
  expect(second?.registered).toEqual([]);
  expect(second?.offlineCalls).toEqual([true, false]);
});

test('every route is settled before a failed setup is rolled back', async () => {
  // With several allowed origins the route calls run side by side. Rolling back
  // as soon as the first one rejects would miss a route registered a moment
  // later, so the origin routes must all settle first.
  const { context, setupFailure, launched } = createContextWithFakeBrowsers(
    {
      step: 'route',
      config: { network: { allowedOrigins: ['a.test', 'b.test', 'c.test'] } },
    },
    { factoryName: 'custom', routeFailsAfter: 2 }
  );

  await expect(context.ensureBrowserContext()).rejects.toBe(setupFailure);
  expect(launched.at(0)?.browserContext.registered).toEqual([]);
});

test('the browser is closed even when its trace cannot be stopped', async () => {
  const { context, launched } = createContextWithFakeBrowsers(TRACING_STEP, {
    setupFails: false,
  });
  const browserContext = (await context.ensureBrowserContext()) as unknown as {
    tracing: { stop: () => Promise<void> };
  };
  browserContext.tracing.stop = () => Promise.reject(new Error('stop failed'));

  // Teardown logs the failure rather than throwing it; what matters is that
  // the browser and its profile are still handed back.
  await context.closeBrowserContext();
  expect(closeCounts(launched)).toEqual([1]);
});
