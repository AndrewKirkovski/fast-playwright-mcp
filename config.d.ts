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

import type * as playwright from 'playwright';

export type ToolCapability =
  | 'core'
  | 'core-tabs'
  | 'core-install'
  | 'vision'
  | 'pdf'
  | 'storage'
  | 'testing'
  | 'network'
  | 'config'
  | 'devtools';

export type Config = {
  /**
   * The browser to use.
   */
  browser?: {
    /**
     * The type of browser to use.
     */
    browserName?: 'chromium' | 'firefox' | 'webkit';

    /**
     * Keep the browser profile in memory, do not save it to disk.
     */
    isolated?: boolean;

    /**
     * Path to a user data directory for browser profile persistence.
     * Temporary directory is created by default.
     */
    userDataDir?: string;

    /**
     * Name of the persistent profile to use within this workspace. Give each
     * concurrent agent its own name so they do not contend for one profile;
     * without it, a server whose profile is already in use falls back to the
     * next free one. Ignored when `userDataDir` is set.
     */
    profile?: string;

    /**
     * Launch options passed to
     * @see https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context
     *
     * This is useful for settings options like `channel`, `headless`, `executablePath`, etc.
     */
    launchOptions?: playwright.LaunchOptions;

    /**
     * Context options for the browser context.
     *
     * This is useful for settings options like `viewport`.
     */
    contextOptions?: playwright.BrowserContextOptions;

    /**
     * Chrome DevTools Protocol endpoint to connect to an existing browser instance in case of Chromium family browsers.
     */
    cdpEndpoint?: string;

    /**
     * Launch the browser binary directly with a CDP debugging port and connect
     * over CDP, instead of letting Playwright own the browser process.
     *
     * Needed when the server and the browser sit on different sides of a
     * process boundary that Playwright's pipe transport cannot cross — most
     * commonly a server running inside WSL driving a Windows Chrome. Leave it
     * unset for same-platform setups, which keep using Playwright's launcher.
     *
     * Requires a Chromium-family browser and `launchOptions.executablePath`.
     */
    cdpLaunch?: {
      /**
       * Whether the mode is on. In a config file the block's presence is the
       * switch, so this defaults to `true` when the block is there; set it to
       * `false` to keep the settings around without using them.
       */
      enabled?: boolean;

      /** TCP port the spawned browser opens its DevTools endpoint on. */
      port?: number;

      /**
       * Dedicated profile directory for the spawned browser, in a form that
       * browser understands — a Windows path such as
       * `C:\Users\<you>\AppData\Local\fast-playwright-mcp\cdp-profile-9222`
       * when spawning a Windows binary from WSL. Use one directory per port and
       * reuse it. It must be absolute and not the root of a drive or a folder
       * directly in it; `~` and `%LOCALAPPDATA%` are not expanded. For a `.exe`
       * browser it must be a Windows path: `/mnt/<drive>/...` is read as the
       * same folder on that drive, and any other path without a drive letter or
       * share is refused. A profile that is already open in another window cannot be
       * reused: the launch hands off to the running instance and never opens the
       * debugging port.
       */
      userDataDir?: string;

      /** Extra flags appended to the spawned browser's command line. */
      args?: string[];

      /**
       * Run the spawned browser headless. Unlike `launchOptions.headless` this
       * has no default: that one is derived from the local `DISPLAY`, which
       * says nothing about a browser launched across a platform boundary.
       */
      headless?: boolean;
    };

    /**
     * Remote endpoint to connect to an existing Playwright server.
     */
    remoteEndpoint?: string;
  };

  server?: {
    /**
     * The port to listen on for SSE or MCP transport.
     */
    port?: number;

    /**
     * The host to bind the server to. Default is localhost. Use 0.0.0.0 to bind to all interfaces.
     */
    host?: string;
  };

  /**
   * List of enabled tool capabilities. Possible values:
   *   - 'core': Core browser automation features.
   *   - 'pdf': PDF generation and manipulation.
   *   - 'vision': Coordinate-based interactions.
   */
  capabilities?: ToolCapability[];

  /**
   * Whether to save the Playwright session into the output directory.
   */
  saveSession?: boolean;

  /**
   * Whether to save the Playwright trace of the session into the output directory.
   */
  saveTrace?: boolean;

  /**
   * The directory to save output files.
   */
  outputDir?: string;

  network?: {
    /**
     * List of origins to allow the browser to request. Default is to allow all. Origins matching both `allowedOrigins` and `blockedOrigins` will be blocked.
     */
    allowedOrigins?: string[];

    /**
     * List of origins to block the browser to request. Origins matching both `allowedOrigins` and `blockedOrigins` will be blocked.
     */
    blockedOrigins?: string[];

    /**
     * Whether the browser HTTP cache is enabled. Defaults to false, so a page's
     * own requests go to the network every time. Chromium disables the cache via
     * CDP; Firefox instead sends `Cache-Control: no-cache, no-store, max-age=0`
     * and `Pragma: no-cache` on every request, which the origin server sees.
     * WebKit has no working equivalent and ignores this setting.
     */
    cacheEnabled?: boolean;
  };

  /**
   * Whether to send image responses to the client. Can be "allow", "omit", or "auto". Defaults to "auto", which sends images if the client can display them.
   */
  imageResponses?: 'allow' | 'omit';
};
