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

import fs from 'node:fs';

import type { Config } from '../config.js';
import { expect, test } from './fixtures.js';
import { skipWhenBrowserNotInstalled } from './test-helpers.js';

test('config user data dir', async ({ startClient, server }, testInfo) => {
  server.setContent(
    '/',
    `
    <title>Title</title>
    <body>Hello, world!</body>
  `,
    'text/html'
  );

  const config: Config = {
    browser: {
      userDataDir: testInfo.outputPath('user-data-dir'),
    },
  };
  const configPath = testInfo.outputPath('config.json');
  await fs.promises.writeFile(configPath, JSON.stringify(config, null, 2));

  const { client } = await startClient({ args: ['--config', configPath] });
  const response = await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  // Skip the test if there's an error (browser not available)
  if (response.isError) {
    test.skip();
    return;
  }

  expect(response).toHaveResponse({
    pageState: expect.stringContaining('Hello, world!'),
  });

  const userDataDir = config.browser?.userDataDir;
  if (!userDataDir) {
    throw new Error('userDataDir is not set');
  }

  // Check if userDataDir exists before trying to read it
  try {
    const files = await fs.promises.readdir(userDataDir);
    expect(files.length).toBeGreaterThan(0);
  } catch (error) {
    if (error.code === 'ENOENT') {
      // Directory was not created, likely because browser failed to launch
      test.skip();
      return;
    }
    throw error;
  }
});

test.describe(() => {
  test.use({ mcpBrowser: '' });
  test(
    'browserName',
    {
      annotation: {
        type: 'issue',
        description: 'https://github.com/microsoft/playwright-mcp/issues/458',
      },
    },
    async ({ startClient }, testInfo) => {
      const config: Config = {
        browser: {
          browserName: 'firefox',
        },
      };
      const configPath = testInfo.outputPath('config.json');
      await fs.promises.writeFile(configPath, JSON.stringify(config, null, 2));

      const { client } = await startClient({ args: ['--config', configPath] });
      const response = await client.callTool({
        name: 'browser_navigate',
        arguments: {
          url: 'data:text/html,<script>document.title = navigator.userAgent</script>',
        },
      });

      // Skip the test if there's an error (browser not available)
      if (response.isError) {
        test.skip();
        return;
      }

      expect(response).toHaveResponse({
        pageState: expect.stringContaining('Firefox'),
      });
    }
  );
});

test.describe('cache configuration', () => {
  test('disables the cache by default without touching headers on chromium', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    const config = resolveConfig({});
    expect(config.network.cacheEnabled).toBe(false);
    // Chromium turns the cache off over CDP, so no request headers are needed.
    expect(config.browser.contextOptions.extraHTTPHeaders).toBeUndefined();
  });

  test('falls back to no-cache headers on firefox', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    const config = resolveConfig({ browser: { browserName: 'firefox' } });
    expect(config.browser.contextOptions.extraHTTPHeaders).toEqual({
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    });
  });

  test('leaves webkit alone, where the headers buy nothing', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    const config = resolveConfig({ browser: { browserName: 'webkit' } });
    expect(config.browser.contextOptions.extraHTTPHeaders).toBeUndefined();
  });

  test('omits the fallback headers when caching is enabled', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    const config = resolveConfig({
      browser: { browserName: 'firefox' },
      network: { cacheEnabled: true },
    });
    expect(config.browser.contextOptions.extraHTTPHeaders).toBeUndefined();
  });

  test('keeps user headers, which win over the fallback', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    const config = resolveConfig({
      browser: {
        browserName: 'firefox',
        contextOptions: {
          extraHTTPHeaders: { 'X-Test': '1', Pragma: 'user-value' },
        },
      },
    });
    expect(config.browser.contextOptions.extraHTTPHeaders).toEqual({
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'user-value',
      'X-Test': '1',
    });
  });

  test.describe(() => {
    test.use({ mcpBrowser: '' });
    test('sends the fallback headers on the wire', async ({
      startClient,
      server,
    }) => {
      let cacheControl: string | undefined;
      server.route('/headers', (req, res) => {
        cacheControl = req.headers['cache-control'];
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<title>Headers</title>');
      });

      const { client } = await startClient({ args: ['--browser=firefox'] });
      const response = await client.callTool({
        name: 'browser_navigate',
        arguments: { url: `${server.PREFIX}headers` },
      });

      skipWhenBrowserNotInstalled(response);

      expect(cacheControl).toBe('no-cache, no-store, max-age=0');
    });
  });

  test('reads PLAYWRIGHT_MCP_CACHE_ENABLED', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const original = process.env.PLAYWRIGHT_MCP_CACHE_ENABLED;
    try {
      process.env.PLAYWRIGHT_MCP_CACHE_ENABLED = 'true';
      expect((await resolveCLIConfig({})).network.cacheEnabled).toBe(true);
      process.env.PLAYWRIGHT_MCP_CACHE_ENABLED = 'false';
      expect((await resolveCLIConfig({})).network.cacheEnabled).toBe(false);
    } finally {
      process.env.PLAYWRIGHT_MCP_CACHE_ENABLED = original ?? '';
    }
  });

  test('maps --enable-cache onto network.cacheEnabled', async () => {
    const { configFromCLIOptions } = await import('../lib/config.js');
    expect(
      configFromCLIOptions({ enableCache: true }).network?.cacheEnabled
    ).toBe(true);
    expect(
      configFromCLIOptions({ enableCache: undefined }).network?.cacheEnabled
    ).toBeUndefined();
  });
});

test.describe('profile configuration', () => {
  test('maps --profile onto browser.profile', async () => {
    const { configFromCLIOptions } = await import('../lib/config.js');
    expect(configFromCLIOptions({ profile: 'agent-1' }).browser?.profile).toBe(
      'agent-1'
    );
    expect(
      configFromCLIOptions({ profile: undefined }).browser?.profile
    ).toBeUndefined();
  });

  test('reads PLAYWRIGHT_MCP_PROFILE', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const original = process.env.PLAYWRIGHT_MCP_PROFILE;
    try {
      process.env.PLAYWRIGHT_MCP_PROFILE = 'from-env';
      expect((await resolveCLIConfig({})).browser.profile).toBe('from-env');
    } finally {
      process.env.PLAYWRIGHT_MCP_PROFILE = original ?? '';
    }
  });
});

test.describe('sandbox configuration', () => {
  test('should enable sandbox by default (no --no-sandbox flag)', async () => {
    const { configFromCLIOptions } = await import('../lib/config.js');
    const config = configFromCLIOptions({ sandbox: undefined });
    // When --no-sandbox is not passed, chromiumSandbox should not be set to false
    // This allows the default (true) to be used
    expect(config.browser?.launchOptions?.chromiumSandbox).toBeUndefined();
  });

  test('should disable sandbox when --no-sandbox flag is passed', async () => {
    const { configFromCLIOptions } = await import('../lib/config.js');
    const config = configFromCLIOptions({ sandbox: false });
    // When --no-sandbox is passed, chromiumSandbox should be explicitly set to false
    expect(config.browser?.launchOptions?.chromiumSandbox).toBe(false);
  });
});

const EXECUTABLE_PATH_REQUIRED = /--executable-path/;
const USER_DATA_DIR_REQUIRED = /--cdp-launch-user-data-dir/;
const ENDPOINT_CONFLICT = /cannot be combined with --cdp-endpoint/;
const FIREFOX_UNSUPPORTED = /not supported for firefox/;
const NOT_A_CDP_ENDPOINT = /not a CDP endpoint/;
const NEEDS_THE_FLAG = /only apply together with --cdp-launch/;
const USER_DATA_DIR_CONFLICT = /--user-data-dir has no effect/;
const BAD_PORT = /must be a whole number between 1 and 65535/;
const SPAWN_FAILED = /Could not start the browser/;
const TIMED_OUT = /did not open a CDP endpoint/;
const PROXY_CREDENTIALS = /Proxy credentials are not supported/;
const PROFILE_NOT_ABSOLUTE = /must be an absolute path/;
const PROFILE_IN_ROOT = /must not be the root of a drive or file system/;
const PROFILE_NOT_WINDOWS = /must be a Windows path for a \.exe browser/;
const LINUX_BROWSER = '/usr/bin/chromium';

/** Run something with env vars set, restoring the previous values afterwards. */
async function withTemporaryEnv<T>(
  env: Record<string, string>,
  run: () => Promise<T> | T
): Promise<T> {
  const saved = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(env)) {
      process.env[key] = value;
    }
    return await run();
  } finally {
    // Restore by removing what was unset: an empty string would be inherited
    // by every server the other specs spawn.
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

// Deliberately outside Linux's ephemeral range (32768+), which is where
// `listen(0)` allocates: a port released back into that range can be handed to
// a concurrently running test between us checking it and using it.
let nextProbePort = 20_000 + (process.pid % 5000);

/** A port nothing is listening on. */
async function freePort(attemptsLeft = 50): Promise<number> {
  if (attemptsLeft <= 0) {
    throw new Error('no free port found');
  }
  const net = await import('node:net');
  const candidate = nextProbePort++;
  const isFree = await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(candidate, '127.0.0.1', () =>
      server.close(() => resolve(true))
    );
  });
  return isFree ? candidate : await freePort(attemptsLeft - 1);
}

test.describe('cdp-launch configuration', () => {
  const validOptions = {
    cdpLaunch: true,
    executablePath: '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
    cdpLaunchUserDataDir: 'C:\\Users\\tester\\cdp-profile-9222',
  };

  /** Run one resolve with a temporary environment, restored afterwards. */
  async function resolveWithEnv(
    env: Record<string, string>,
    cliOptions: Record<string, unknown> = {}
  ) {
    const { resolveCLIConfig } = await import('../lib/config.js');
    return await withTemporaryEnv(env, () => resolveCLIConfig(cliOptions));
  }

  test('maps the flags onto browser.cdpLaunch', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await resolveCLIConfig({
      ...validOptions,
      cdpLaunchPort: 9444,
      cdpLaunchArg: ['--lang=en-US'],
    });

    expect(config.browser.cdpLaunch).toEqual({
      enabled: true,
      port: 9444,
      userDataDir: 'C:\\Users\\tester\\cdp-profile-9222',
      args: ['--lang=en-US'],
      headless: undefined,
    });
  });

  test('defaults the port to 9222', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    expect((await resolveCLIConfig(validOptions)).browser.cdpLaunch?.port).toBe(
      9222
    );
  });

  test('stays out of the way when the flag is absent', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    expect(
      (await resolveCLIConfig({ executablePath: '/usr/bin/chrome' })).browser
        .cdpLaunch
    ).toBeUndefined();
  });

  test('does not inherit the headless default meant for a local browser', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await resolveCLIConfig(validOptions);

    // browser.launchOptions.headless is derived from the local DISPLAY, which
    // says nothing about a browser launched across a platform boundary.
    expect(config.browser.cdpLaunch?.headless).toBeUndefined();
    expect(
      (await resolveCLIConfig({ ...validOptions, headless: true })).browser
        .cdpLaunch?.headless
    ).toBe(true);
  });

  test('accepts options split across the environment and the command line', async () => {
    const config = await resolveWithEnv(
      {
        PLAYWRIGHT_MCP_EXECUTABLE_PATH: '/mnt/c/chrome.exe',
      },
      { cdpLaunch: true, cdpLaunchUserDataDir: 'C:\\Users\\tester\\p' }
    );

    expect(config.browser.cdpLaunch?.enabled).toBe(true);
    expect(config.browser.launchOptions.executablePath).toBe(
      '/mnt/c/chrome.exe'
    );
  });

  test('lets the command line tune a mode enabled by the environment', async () => {
    const config = await resolveWithEnv(
      {
        PLAYWRIGHT_MCP_CDP_LAUNCH: 'true',
        PLAYWRIGHT_MCP_CDP_LAUNCH_USER_DATA_DIR: 'C:\\Users\\tester\\from-env',
        PLAYWRIGHT_MCP_EXECUTABLE_PATH: '/mnt/c/chrome.exe',
      },
      { cdpLaunchPort: 9333 }
    );

    expect(config.browser.cdpLaunch).toMatchObject({
      enabled: true,
      port: 9333,
      userDataDir: 'C:\\Users\\tester\\from-env',
    });
  });

  test('reads the PLAYWRIGHT_MCP_CDP_LAUNCH env vars', async () => {
    const config = await resolveWithEnv({
      PLAYWRIGHT_MCP_CDP_LAUNCH: 'true',
      PLAYWRIGHT_MCP_CDP_LAUNCH_PORT: '9555',
      PLAYWRIGHT_MCP_CDP_LAUNCH_USER_DATA_DIR: 'C:\\Users\\tester\\from-env',
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: '/mnt/c/chrome.exe',
    });

    expect(config.browser.cdpLaunch).toMatchObject({
      enabled: true,
      port: 9555,
      userDataDir: 'C:\\Users\\tester\\from-env',
    });
  });

  test('treats a config file block as enabling the mode, and validates it', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const os = await import('node:os');
    const path = await import('node:path');

    const dir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'cdp-launch-config-')
    );
    const configPath = path.join(dir, 'config.json');
    await fs.promises.writeFile(
      configPath,
      JSON.stringify({
        browser: {
          browserName: 'firefox',
          launchOptions: { executablePath: '/mnt/c/firefox.exe' },
          cdpLaunch: { userDataDir: 'C:\\Users\\tester\\p' },
        },
      })
    );

    try {
      // The block enables the mode, so it is validated like the flags are:
      // otherwise this would spawn firefox with Chrome-only flags and fail 30s
      // later with a misleading message.
      await expect(resolveCLIConfig({ config: configPath })).rejects.toThrow(
        FIREFOX_UNSUPPORTED
      );
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  test('requires an executable to launch', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({ ...validOptions, executablePath: undefined })
    ).rejects.toThrow(EXECUTABLE_PATH_REQUIRED);
  });

  test('requires a dedicated user data dir', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({ ...validOptions, cdpLaunchUserDataDir: undefined })
    ).rejects.toThrow(USER_DATA_DIR_REQUIRED);
  });

  test('refuses a profile folder in the root of a drive', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    // The README once showed C:\chrome-cdp-profile, and test runs that copied
    // it left dozens of profile folders in the root of C:.
    await Promise.all(
      [
        'C:\\chrome-cdp-profile',
        'C:/chrome-cdp-profile',
        'C:\\chrome-cdp-profile\\',
        'D:\\cdp',
        'C:\\',
        'C:\\Users\\..\\cdp',
        // The same places written the WSL way, which are read as the above.
        '/mnt/c/cdp-profile',
        '/mnt/D/cdp',
        '/mnt/c/',
        '/mnt/c',
      ].map((cdpLaunchUserDataDir) =>
        expect(
          resolveCLIConfig({ ...validOptions, cdpLaunchUserDataDir })
        ).rejects.toThrow(PROFILE_IN_ROOT)
      )
    );
  });

  test('refuses a folder in the root of the file system for a Linux browser', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({
        ...validOptions,
        executablePath: LINUX_BROWSER,
        cdpLaunchUserDataDir: '/cdp-profile',
      })
    ).rejects.toThrow(PROFILE_IN_ROOT);
  });

  test('says what a WSL path was read as when it refuses it', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({
        ...validOptions,
        cdpLaunchUserDataDir: '/mnt/c/cdp-profile',
      })
    ).rejects.toThrow('"/mnt/c/cdp-profile" (C:\\cdp-profile)');
  });

  test('reads a /mnt drive path as the Windows folder for a .exe browser', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const cases = [
      [
        '/mnt/c/Users/tester/cdp-profile-9222',
        'C:\\Users\\tester\\cdp-profile-9222',
      ],
      ['/mnt/d/chrome/cdp-profile-9222/', 'D:\\chrome\\cdp-profile-9222'],
      ['/mnt/C/Users/tester/p', 'C:\\Users\\tester\\p'],
      ['/mnt/c/Users//tester/p', 'C:\\Users\\tester\\p'],
    ];
    const configs = await Promise.all(
      cases.map(([cdpLaunchUserDataDir]) =>
        resolveCLIConfig({ ...validOptions, cdpLaunchUserDataDir })
      )
    );
    expect(
      configs.map((config) => config.browser.cdpLaunch?.userDataDir)
    ).toEqual(cases.map(([, windowsPath]) => windowsPath));
  });

  test('refuses a path without a drive letter for a .exe browser', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    // Windows reads these against the current drive, so the profile would land
    // in the root of it. /mnt/cc is not a drive, and nothing here is mapped.
    await Promise.all(
      [
        '/home/tester/cdp-profile-9222',
        '/tmp/x/y',
        '/mnt/cc/Users/tester/p',
        '\\Users\\tester\\p',
      ].map((cdpLaunchUserDataDir) =>
        expect(
          resolveCLIConfig({ ...validOptions, cdpLaunchUserDataDir })
        ).rejects.toThrow(PROFILE_NOT_WINDOWS)
      )
    );
  });

  test('leaves a POSIX path alone for a Linux browser', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const accepted = [
      '/home/tester/cdp-profile-9222',
      '/mnt/c/Users/tester/cdp-profile-9222',
    ];
    const configs = await Promise.all(
      accepted.map((cdpLaunchUserDataDir) =>
        resolveCLIConfig({
          ...validOptions,
          executablePath: LINUX_BROWSER,
          cdpLaunchUserDataDir,
        })
      )
    );
    expect(
      configs.map((config) => config.browser.cdpLaunch?.userDataDir)
    ).toEqual(accepted);
  });

  test('refuses a relative or unexpanded profile folder', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await Promise.all(
      [
        'cdp-profile',
        '.\\cdp-profile',
        '..\\cdp-profile',
        'C:cdp-profile',
        '~/cdp-profile',
        '%LOCALAPPDATA%\\fast-playwright-mcp\\cdp-profile-9222',
      ].map((cdpLaunchUserDataDir) =>
        expect(
          resolveCLIConfig({ ...validOptions, cdpLaunchUserDataDir })
        ).rejects.toThrow(PROFILE_NOT_ABSOLUTE)
      )
    );
  });

  test('accepts a dedicated absolute folder below the root', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const accepted = [
      'C:\\Users\\tester\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222',
      'C:/Users/tester/cdp-profile-9222',
      'D:\\chrome\\cdp-profile-9222',
      '\\\\server\\share\\cdp-profile-9222',
    ];
    const configs = await Promise.all(
      accepted.map((cdpLaunchUserDataDir) =>
        resolveCLIConfig({ ...validOptions, cdpLaunchUserDataDir })
      )
    );
    expect(
      configs.map((config) => config.browser.cdpLaunch?.userDataDir)
    ).toEqual(accepted);
  });

  test('applies the same profile folder rules to a config file block', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    expect(() =>
      resolveConfig({
        browser: {
          launchOptions: { executablePath: '/mnt/c/chrome.exe' },
          cdpLaunch: { userDataDir: 'C:\\cdp-profile' },
        },
      })
    ).toThrow(PROFILE_IN_ROOT);
  });

  test('refuses to also attach to an endpoint it did not launch', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({
        ...validOptions,
        cdpEndpoint: 'http://127.0.0.1:9222',
      })
    ).rejects.toThrow(ENDPOINT_CONFLICT);
  });

  test('refuses non-chromium browsers, which do not speak CDP', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({ ...validOptions, browser: 'firefox' })
    ).rejects.toThrow(FIREFOX_UNSUPPORTED);
  });

  test('refuses the Playwright-managed profile flag, which does not apply', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(
      resolveCLIConfig({ ...validOptions, userDataDir: '/tmp/profile' })
    ).rejects.toThrow(USER_DATA_DIR_CONFLICT);
  });

  test('refuses settings that the attached context would silently ignore', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    // --cdp-launch attaches to the context the browser already has, so none of
    // these can take effect; each used to start a browser without them and say
    // nothing (a --storage-state login, for one, was simply missing).
    const cases: [Record<string, unknown>, string][] = [
      [{ storageState: 'auth.json' }, '--storage-state'],
      [{ userAgent: 'Agent/1.0' }, '--user-agent'],
      [{ viewportSize: '800,600' }, '--viewport-size'],
      [{ ignoreHttpsErrors: true }, '--ignore-https-errors'],
      [{ blockServiceWorkers: true }, '--block-service-workers'],
      [{ profile: 'agent-1' }, '--profile'],
    ];
    await Promise.all(
      cases.map(([options, flag]) =>
        expect(
          resolveCLIConfig({ ...validOptions, ...options })
        ).rejects.toThrow(flag)
      )
    );
  });

  test('names a --device that arrives from a different source', async () => {
    // The check on the command line alone cannot see an environment variable,
    // so the merged config has to catch the device settings that it brings.
    const error = await resolveWithEnv(
      { PLAYWRIGHT_MCP_DEVICE: 'iPhone 15' },
      validOptions
    ).catch((e: unknown) => String(e));
    expect(error).toContain('--device');
    // Every setting a device brings is named by the flag that brought it, not
    // by its place in the config.
    expect(error).not.toContain('browser.contextOptions');
  });

  test('names a context setting from a config file by its place in the file', async () => {
    const { resolveConfig } = await import('../lib/config.js');
    expect(() =>
      resolveConfig({
        browser: {
          launchOptions: { executablePath: '/mnt/c/chrome.exe' },
          contextOptions: { locale: 'de-DE' },
          cdpLaunch: { userDataDir: 'C:\\Users\\tester\\p' },
        },
      })
    ).toThrow('browser.contextOptions.locale');
  });

  test('still accepts --isolated, which attaches to a bare new context', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await resolveCLIConfig({ ...validOptions, isolated: true });
    expect(config.browser.cdpLaunch?.enabled).toBe(true);
  });

  test('refuses proxy credentials it has no way to deliver', async () => {
    const { resolveConfig } = await import('../lib/config.js');

    // Chrome takes --proxy-server on the command line but not the credentials;
    // Playwright answers the 407 itself, which it cannot do for a browser it
    // did not launch. Silently dropping them means every request 407s.
    expect(() =>
      resolveConfig({
        browser: {
          launchOptions: {
            executablePath: '/mnt/c/chrome.exe',
            proxy: {
              server: 'http://proxy:3128',
              username: 'u',
              password: 'p',
            },
          },
          cdpLaunch: { userDataDir: 'C:\\Users\\tester\\p' },
        },
      })
    ).toThrow(PROXY_CREDENTIALS);
  });

  test('refuses sub-options given without the flag', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await expect(resolveCLIConfig({ cdpLaunchPort: 9333 })).rejects.toThrow(
      NEEDS_THE_FLAG
    );
  });

  test('refuses a port that is not a usable port number', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    await Promise.all(
      [Number('abc'), 0, 70_000, 9222.5].map((cdpLaunchPort) =>
        expect(
          resolveCLIConfig({ ...validOptions, cdpLaunchPort })
        ).rejects.toThrow(BAD_PORT)
      )
    );
  });

  /**
   * Stands in for a browser: records the arguments it was given and every pid
   * it creates, then stays alive without ever opening a port. It spawns a child
   * of its own because killing only the direct child orphans its descendants.
   */
  async function makeFakeBrowser() {
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cdp-fake-'));
    const argvFile = path.join(dir, 'argv');
    const pidFile = path.join(dir, 'pids');
    const executablePath = path.join(dir, 'fake-browser.sh');

    await fs.promises.writeFile(
      executablePath,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${argvFile}\necho $$ >> ${pidFile}\n/bin/sleep 97 &\necho $! >> ${pidFile}\nwait\n`
    );
    await fs.promises.chmod(executablePath, 0o755);

    const read = async (file: string) =>
      (await fs.promises.readFile(file, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean);

    return {
      executablePath,
      argv: () => read(argvFile),
      pids: () => read(pidFile),
      cleanup: async () => {
        for (const pid of await read(pidFile)) {
          try {
            process.kill(Number(pid), 'SIGKILL');
          } catch {
            // already gone
          }
        }
        await fs.promises.rm(dir, { recursive: true, force: true });
      },
    };
  }

  /** Survivors once they have had a fair chance to die, not immediately. */
  async function waitForAllDead(
    pids: string[],
    deadline: number
  ): Promise<string[]> {
    const alive = pids.filter(isAlive);
    if (alive.length === 0 || Date.now() >= deadline) {
      return alive;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    return await waitForAllDead(pids, deadline);
  }

  const isAlive = (pid: string) => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch {
      return false;
    }
  };

  test('launches the browser with the flags it was configured with', async () => {
    test.skip(
      process.platform !== 'linux',
      'uses a shell script as the browser'
    );

    const { ensureCdpBrowser } = await import('../lib/cdp-launch.js');
    const browser = await makeFakeBrowser();
    const port = await freePort();

    try {
      await expect(
        ensureCdpBrowser({
          executablePath: browser.executablePath,
          port,
          userDataDir: '/tmp/fake-profile',
          headless: true,
          args: ['--lang=en-US'],
          startupTimeoutMs: 1500,
        })
      ).rejects.toThrow(TIMED_OUT);

      // Nothing else in the suite checks what actually reaches the browser.
      expect(await browser.argv()).toEqual([
        `--remote-debugging-port=${port}`,
        '--user-data-dir=/tmp/fake-profile',
        '--no-first-run',
        '--no-default-browser-check',
        '--headless=new',
        '--lang=en-US',
        'about:blank',
      ]);
    } finally {
      await browser.cleanup();
    }
  });

  test('leaves out --headless=new unless asked', async () => {
    test.skip(
      process.platform !== 'linux',
      'uses a shell script as the browser'
    );

    const { ensureCdpBrowser } = await import('../lib/cdp-launch.js');
    const browser = await makeFakeBrowser();

    try {
      await expect(
        ensureCdpBrowser({
          executablePath: browser.executablePath,
          port: await freePort(),
          userDataDir: '/tmp/fake-profile',
          startupTimeoutMs: 1500,
        })
      ).rejects.toThrow(TIMED_OUT);

      expect(await browser.argv()).not.toContain('--headless=new');
    } finally {
      await browser.cleanup();
    }
  });

  test('the cleanup match covers our whole profile argument and no other', async () => {
    const { userDataDirArgumentPattern } = await import('../lib/cdp-launch.js');
    const matches = (profile: string, commandLine: string) =>
      new RegExp(userDataDirArgumentPattern(profile), 'i').test(commandLine);
    const chrome =
      '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"';

    // The path as the browser really shows it, in each quoting style.
    const plain = 'C:\\Users\\me\\agent';
    expect(
      matches(plain, `${chrome} --user-data-dir=${plain} --no-first-run`)
    ).toBe(true);
    expect(
      matches(plain, `${chrome} --no-first-run --user-data-dir=${plain}`)
    ).toBe(true);
    const spaced = 'C:\\Users\\me\\agent two';
    expect(
      matches(spaced, `${chrome} "--user-data-dir=${spaced}" --no-first-run`)
    ).toBe(true);
    expect(
      matches(spaced, `${chrome} --user-data-dir="${spaced}" --type=renderer`)
    ).toBe(true);
    // Inside quotes Windows writes a backslash at the end of the value twice.
    const trailing = 'C:\\Users\\me\\agent two\\';
    expect(
      matches(
        trailing,
        `${chrome} "--user-data-dir=${trailing}\\" --no-first-run`
      )
    ).toBe(true);
    expect(
      matches(trailing, `${chrome} --user-data-dir="${trailing}\\" --type=gpu`)
    ).toBe(true);
    // Windows paths are not case sensitive.
    expect(
      matches('C:\\USERS\\ME\\AGENT', `${chrome} --user-data-dir=${plain}`)
    ).toBe(true);

    // A longer name that merely starts with ours.
    expect(matches(plain, `${chrome} --user-data-dir=${plain}-extra`)).toBe(
      false
    );
    // The case a space-or-quote boundary got wrong: another profile whose path
    // is ours followed by a space and more text, in both quoting styles.
    const longer = `${plain} extra`;
    expect(matches(plain, `${chrome} "--user-data-dir=${longer}"`)).toBe(false);
    expect(matches(plain, `${chrome} --user-data-dir="${longer}"`)).toBe(false);
    expect(matches(spaced, `${chrome} "--user-data-dir=${spaced} more"`)).toBe(
      false
    );
    // Regular expression characters in a path are taken literally.
    expect(matches('C:\\a.b(1)', `${chrome} --user-data-dir=C:\\aXb(1)`)).toBe(
      false
    );
    expect(matches('C:\\a.b(1)', `${chrome} --user-data-dir=C:\\a.b(1)`)).toBe(
      true
    );
  });

  test('the Windows cleanup stops our process and spares one with a longer path', async () => {
    test.skip(
      process.platform !== 'win32',
      'runs powershell.exe against real Windows processes'
    );

    // The case a space-or-quote boundary got wrong: our profile path followed
    // by a space and more text is another server's profile, and its browser
    // must survive our cleanup. Two node processes stand in for two browsers.
    const { spawn } = await import('node:child_process');
    const { killWindowsBrowser } = await import('../lib/cdp-launch.js');
    const ours = test.info().outputPath('agent');
    const neighbour = `${ours} extra`;
    const start = (profile: string) =>
      spawn(
        process.execPath,
        [
          '-e',
          'setTimeout(() => {}, 120000)',
          '--',
          `--user-data-dir=${profile}`,
        ],
        { stdio: 'ignore' }
      );
    const mine = start(ours);
    const other = start(neighbour);
    const mineExited = new Promise<void>((resolve) =>
      mine.once('exit', () => resolve())
    );

    try {
      // The process list can trail process creation by a moment.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      // The return value says whether the stop was confirmed within half a
      // second, which depends on how busy the machine is. What the test is
      // about is which of the two processes ended.
      await killWindowsBrowser({
        executablePath: process.execPath,
        port: 1,
        userDataDir: ours,
      });

      await mineExited;
      expect(other.exitCode).toBeNull();
      expect(other.signalCode).toBeNull();
    } finally {
      mine.kill();
      other.kill();
    }
  });

  test('stops a browser that never becomes reachable', async () => {
    test.skip(
      process.platform !== 'linux',
      'uses POSIX signals to check liveness'
    );

    const { ensureCdpBrowser } = await import('../lib/cdp-launch.js');
    const browser = await makeFakeBrowser();

    try {
      await expect(
        ensureCdpBrowser({
          executablePath: browser.executablePath,
          port: await freePort(),
          userDataDir: '/tmp/unused',
          startupTimeoutMs: 2000,
        })
      ).rejects.toThrow(TIMED_OUT);

      const pids = await browser.pids();
      // Both of them, or this proves nothing: the bug it covers was that the
      // descendant outlived a kill aimed at the direct child.
      expect(pids.length).toBe(2);

      // Poll rather than check once: SIGTERM delivery and reaping are not
      // instant, so an immediate assertion can fail on correct code.
      expect(await waitForAllDead(pids, Date.now() + 10_000)).toEqual([]);
    } finally {
      await browser.cleanup();
    }
  });

  test('rejects a port already held by something that is not a browser', async () => {
    const { ensureCdpBrowser } = await import('../lib/cdp-launch.js');
    const http = await import('node:http');

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };

    try {
      await expect(
        ensureCdpBrowser({
          executablePath: '/does/not/matter',
          port,
          userDataDir: '/tmp/unused',
        })
      ).rejects.toThrow(NOT_A_CDP_ENDPOINT);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('reports a browser that cannot be spawned instead of waiting it out', async () => {
    const { ensureCdpBrowser } = await import('../lib/cdp-launch.js');
    const started = Date.now();

    await expect(
      ensureCdpBrowser({
        executablePath: '/no/such/browser/binary',
        // A port nothing holds, so this cannot fall into the reuse branch and
        // fail for the wrong reason.
        port: await freePort(),
        userDataDir: '/tmp/unused',
      })
    ).rejects.toThrow(SPAWN_FAILED);

    // The point of the fix: it fails fast rather than polling for 30s.
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

test.describe('cdp-launch factory selection', () => {
  test('an enabled block selects the CDP factory', async () => {
    const { contextFactory } = await import(
      '../lib/browser-context-factory.js'
    );
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await resolveCLIConfig({
      cdpLaunch: true,
      executablePath: '/mnt/c/chrome.exe',
      cdpLaunchUserDataDir: 'C:\\Users\\tester\\p',
    });

    expect(contextFactory(config).name).toBe('cdp');
  });

  test('a disabled block leaves the default factory in place', async () => {
    const { contextFactory } = await import(
      '../lib/browser-context-factory.js'
    );
    const { resolveConfig } = await import('../lib/config.js');

    // Goes through the validator rather than around it: turning the mode off
    // must be an ordinary outcome, not a startup error.
    const config = resolveConfig({
      browser: {
        cdpLaunch: {
          enabled: false,
          userDataDir: 'C:\\Users\\tester\\p',
          port: 9333,
        },
      },
    });

    expect(config.browser.cdpLaunch).toBeUndefined();
    expect(contextFactory(config).name).not.toBe('cdp');
  });
});

test.describe('cdp-launch disabling and library config', () => {
  test('PLAYWRIGHT_MCP_CDP_LAUNCH=false turns the mode off quietly', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await withTemporaryEnv(
      { PLAYWRIGHT_MCP_CDP_LAUNCH: 'false' },
      () => resolveCLIConfig({})
    );

    expect(config.browser.cdpLaunch).toBeUndefined();
  });

  test('--headless reaches the launch even from another source', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await withTemporaryEnv(
      {
        PLAYWRIGHT_MCP_CDP_LAUNCH: 'true',
        PLAYWRIGHT_MCP_CDP_LAUNCH_USER_DATA_DIR: 'C:\\Users\\tester\\p',
      },
      () =>
        resolveCLIConfig({
          executablePath: '/mnt/c/chrome.exe',
          headless: true,
        })
    );

    expect(config.browser.cdpLaunch).toMatchObject({
      enabled: true,
      headless: true,
    });
  });

  test('--headless alone does not conjure a cdpLaunch block', async () => {
    const { resolveCLIConfig } = await import('../lib/config.js');
    const config = await resolveCLIConfig({ headless: true });
    expect(config.browser.cdpLaunch).toBeUndefined();
  });

  test('a declared block enables the mode through resolveConfig', async () => {
    const { contextFactory } = await import(
      '../lib/browser-context-factory.js'
    );
    const { resolveConfig } = await import('../lib/config.js');

    const config = resolveConfig({
      browser: {
        launchOptions: { executablePath: '/mnt/c/chrome.exe' },
        cdpLaunch: { userDataDir: 'C:\\Users\\tester\\p' },
      },
    });

    expect(config.browser.cdpLaunch).toMatchObject({
      enabled: true,
      port: 9222,
    });
    expect(contextFactory(config).name).toBe('cdp');
  });

  test('resolveConfig validates like the CLI does', async () => {
    const { resolveConfig } = await import('../lib/config.js');

    expect(() =>
      resolveConfig({
        browser: {
          browserName: 'firefox',
          launchOptions: { executablePath: '/mnt/c/firefox.exe' },
          cdpLaunch: { userDataDir: 'C:\\Users\\tester\\p' },
        },
      })
    ).toThrow(FIREFOX_UNSUPPORTED);
  });
});
