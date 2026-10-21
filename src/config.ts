import { promises as fsPromises } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join as pathJoin, win32 } from 'node:path';
import type { BrowserContextOptions, LaunchOptions } from 'playwright';
import { devices } from 'playwright';
import type { Config, ToolCapability } from '../config.js';
import { sanitizeForFilePath } from './utils/guid.js';
export type CLIOptions = {
  allowedOrigins?: string[];
  blockedOrigins?: string[];
  blockServiceWorkers?: boolean;
  browser?: string;
  caps?: string[];
  cdpEndpoint?: string;
  cdpLaunch?: boolean;
  cdpLaunchArg?: string[];
  cdpLaunchPort?: number;
  cdpLaunchUserDataDir?: string;
  config?: string;
  device?: string;
  enableCache?: boolean;
  executablePath?: string;
  headless?: boolean;
  host?: string;
  ignoreHttpsErrors?: boolean;
  isolated?: boolean;
  imageResponses?: 'allow' | 'omit';
  sandbox?: boolean;
  outputDir?: string;
  port?: number;
  profile?: string;
  proxyBypass?: string;
  proxyServer?: string;
  saveSession?: boolean;
  saveTrace?: boolean;
  storageState?: string;
  userAgent?: string;
  userDataDir?: string;
  viewportSize?: string;
};
/** Conventional Chrome DevTools port, used when --cdp-launch-port is omitted. */
export const DEFAULT_CDP_LAUNCH_PORT = 9222;

/** A root (`C:\`, `/`) or a folder sitting directly in one (`C:\name`, `/name`). */
const ROOT_OR_ROOT_CHILD = /^(?:[A-Za-z]:)?[\\/]+[^\\/]*[\\/]*$/;
/** A Windows absolute path: a drive letter, or a UNC share. */
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/;
/** How WSL shows a Windows drive: `/mnt/c`, `/mnt/c/Users/me`. */
const WSL_DRIVE_PATH = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/;
const WINDOWS_EXECUTABLE = /\.exe$/i;
/** What each browser context setting is called on the command line, for the
 *  error about settings --cdp-launch cannot apply. A setting from a config file
 *  that has no flag is named by its place in the file. */
const CONTEXT_SETTING_FLAGS: Partial<Record<string, string>> = {
  storageState: '--storage-state',
  userAgent: '--user-agent or --device',
  viewport: '--viewport-size or --device',
  ignoreHTTPSErrors: '--ignore-https-errors',
  serviceWorkers: '--block-service-workers',
  screen: '--device',
  deviceScaleFactor: '--device',
  isMobile: '--device',
  hasTouch: '--device',
  defaultBrowserType: '--device',
};

const defaultConfig: FullConfig = {
  browser: {
    browserName: 'chromium',
    launchOptions: {
      channel: 'chrome',
      headless: platform() === 'linux' && !process.env.DISPLAY,
      chromiumSandbox: true,
    },
    contextOptions: {
      viewport: null,
    },
  },
  network: {
    allowedOrigins: undefined,
    blockedOrigins: undefined,
    // Cache off by default: agents re-navigate constantly and a warm cache
    // silently serves stale assets. Opt back in with --enable-cache.
    cacheEnabled: false,
  },
  server: {},
  saveTrace: false,
};
type BrowserUserConfig = NonNullable<Config['browser']>;
export type FullConfig = Config & {
  browser: Omit<BrowserUserConfig, 'browserName'> & {
    browserName: 'chromium' | 'firefox' | 'webkit';
    launchOptions: NonNullable<BrowserUserConfig['launchOptions']>;
    contextOptions: NonNullable<BrowserUserConfig['contextOptions']>;
  };
  network: NonNullable<Config['network']>;
  saveTrace: boolean;
  server: NonNullable<Config['server']>;
};
const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-cache, no-store, max-age=0',
  Pragma: 'no-cache',
};
/** Chromium disables the HTTP cache over CDP at runtime (see Context). Firefox
 *  has no CDP equivalent but does honour no-cache request headers, so it gets
 *  those instead. WebKit ignores them for subresources — pinned by 'webkit has no
 *  cache control' in tests/network-control.spec.ts — so it is left alone rather
 *  than showing every origin server headers that buy nothing.
 *  User-supplied headers win over the injected ones. */
function applyCacheHeaderFallback(config: FullConfig): FullConfig {
  if (config.network.cacheEnabled || config.browser.browserName !== 'firefox') {
    return config;
  }
  config.browser.contextOptions = {
    ...config.browser.contextOptions,
    extraHTTPHeaders: {
      ...NO_CACHE_HEADERS,
      ...config.browser.contextOptions.extraHTTPHeaders,
    },
  };
  return config;
}
export function resolveConfig(config: Config): FullConfig {
  const result = mergeConfig(defaultConfig, normalizeDeclaredCdpLaunch(config));
  validateCdpLaunchConfig(result);
  return applyCacheHeaderFallback(result);
}
export async function resolveCLIConfig(
  cliOptions: CLIOptions
): Promise<FullConfig> {
  const configInFile = await loadConfig(cliOptions.config);
  const envOverrides = configFromEnv();
  const cliOverrides = configFromCLIOptions(cliOptions);
  let result = defaultConfig;
  result = mergeConfig(result, normalizeDeclaredCdpLaunch(configInFile));
  result = mergeConfig(result, envOverrides);
  result = mergeConfig(result, cliOverrides);
  validateCdpLaunchConfig(result);
  return applyCacheHeaderFallback(result);
}

/**
 * In a config file — or a Config handed to createConnection — the block's
 * presence is the switch, since there is no flag to pass, so treat it as
 * enabled unless it says otherwise.
 */
function normalizeDeclaredCdpLaunch(declared: Config): Config {
  const cdpLaunch = declared.browser?.cdpLaunch;
  if (!cdpLaunch || cdpLaunch.enabled !== undefined) {
    return declared;
  }
  return {
    ...declared,
    browser: {
      ...declared.browser,
      cdpLaunch: { ...cdpLaunch, enabled: true },
    },
  };
}

/**
 * The profile path goes to the browser untouched: nothing expands `~` or
 * `%LOCALAPPDATA%`, and a relative path lands in whatever folder the browser was
 * started from. A folder directly in the root of a drive is refused as well,
 * because that is where the stray profile folders of earlier test runs ended up.
 * Both forms of separator are accepted because the path is in the browser's
 * format, not necessarily the format of the platform this server runs on.
 */
function validateCdpLaunchUserDataDir(
  userDataDir: string,
  windowsBrowser: boolean,
  given = userDataDir
): void {
  // Show what the user typed, and what it was read as when that differs.
  const shown =
    given === userDataDir ? `"${given}"` : `"${given}" (${userDataDir})`;
  if (!win32.isAbsolute(userDataDir)) {
    throw new Error(
      `--cdp-launch-user-data-dir must be an absolute path, got ${shown}. ` +
        'A relative path depends on the folder the browser starts in, and ~ and ' +
        '%LOCALAPPDATA% are not expanded, so write the full path out ' +
        '(for example C:\\Users\\<you>\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222).'
    );
  }
  if (windowsBrowser && !WINDOWS_ABSOLUTE_PATH.test(userDataDir)) {
    // A rooted path without a drive letter means "the current drive" to Windows,
    // so `/home/me/profile` would land in `C:\home\me\profile`.
    throw new Error(
      `--cdp-launch-user-data-dir must be a Windows path for a .exe browser, got ${shown}. ` +
        'A path such as /home/me/profile is read against the current drive, which ' +
        'puts the profile folder in the root of it. Use a path with a drive letter ' +
        '(for example C:\\Users\\<you>\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222), ' +
        'or /mnt/c/Users/<you>/... which is read as the same folder on C:.'
    );
  }
  if (ROOT_OR_ROOT_CHILD.test(win32.normalize(userDataDir))) {
    throw new Error(
      `--cdp-launch-user-data-dir must not be the root of a drive or file system, or a folder directly in it, got ${shown}. ` +
        'The browser would leave its profile folder there. Use a folder further down, ' +
        'dedicated to one port (for example ' +
        'C:\\Users\\<you>\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222).'
    );
  }
}

/**
 * Settings the merged config carries that --cdp-launch cannot apply. It attaches
 * to the context the browser already has, or makes a bare one with --isolated,
 * so nothing that configures a context Playwright creates (`contextOptions`) or
 * picks a Playwright-managed profile (`profile`) takes effect. Naming them is
 * better than starting a logged-out browser that was meant to be logged in.
 */
function settingsIgnoredByCdpLaunch(config: FullConfig): string[] {
  const { profile, contextOptions } = config.browser;
  const names = new Set<string>();
  if (profile) {
    names.add('--profile');
  }
  for (const [key, value] of Object.entries(contextOptions)) {
    // The default `viewport: null` is the absence of a setting.
    const isDefault = value === undefined || (key === 'viewport' && !value);
    if (!isDefault) {
      names.add(CONTEXT_SETTING_FLAGS[key] ?? `browser.contextOptions.${key}`);
    }
  }
  return [...names];
}

/**
 * Read a WSL mount path as the Windows path it stands for: `/mnt/c/Users/me`
 * is `C:\Users\me`. Someone starting `chrome.exe` from WSL writes both the
 * executable and the profile folder as `/mnt/c/...`, and Windows would read
 * the second one as `\mnt\c\...` on its current drive. Anything else is
 * returned as it was.
 */
function windowsPathFromWslMount(path: string): string {
  const match = WSL_DRIVE_PATH.exec(path);
  if (!match) {
    return path;
  }
  const [, drive, rest = ''] = match;
  return `${drive.toUpperCase()}:\\${rest.split('/').filter(Boolean).join('\\')}`;
}

/**
 * --cdp-launch takes over browser startup from Playwright, so it needs enough
 * information to do that job itself and cannot be combined with the options
 * that assume Playwright is still in charge.
 *
 * This runs on the fully merged config rather than on one source, so a setup
 * that spreads its options across an `env` block, the command line and a config
 * file is judged on what it actually adds up to.
 */
function validateCdpLaunchConfig(config: FullConfig): void {
  const { cdpLaunch, cdpEndpoint, browserName, launchOptions, userDataDir } =
    config.browser;
  if (!cdpLaunch) {
    return;
  }
  if (!cdpLaunch.enabled) {
    // Settings without the mode. Turned off on purpose is fine and simply
    // means off; settings with nothing ever turning it on is a mistake worth
    // reporting. `headless` is not counted — it rides along in this node for
    // the launch path but is an ordinary option in its own right.
    const tuned = [cdpLaunch.port, cdpLaunch.userDataDir, cdpLaunch.args].some(
      (value) => value !== undefined
    );
    if (tuned && cdpLaunch.enabled === undefined) {
      throw new Error(
        '--cdp-launch-port, --cdp-launch-user-data-dir and --cdp-launch-arg only apply ' +
          'together with --cdp-launch.'
      );
    }
    config.browser.cdpLaunch = undefined;
    return;
  }
  if (cdpEndpoint) {
    throw new Error(
      '--cdp-launch launches the browser itself and cannot be combined with --cdp-endpoint. ' +
        'Use --cdp-endpoint alone to attach to a browser you started yourself.'
    );
  }
  if (!launchOptions?.executablePath) {
    throw new Error(
      '--cdp-launch requires --executable-path pointing at the browser binary to launch.'
    );
  }
  if (!cdpLaunch.userDataDir) {
    throw new Error(
      '--cdp-launch requires --cdp-launch-user-data-dir. It must be a dedicated profile ' +
        'directory in a form the launched browser understands (a Windows path such as ' +
        'C:\\Users\\<you>\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222 when launching ' +
        'a Windows browser from WSL), used for one port only, because a ' +
        'profile that is already open makes the launch hand off to the running instance ' +
        'and never open the debugging port.'
    );
  }
  const windowsBrowser = WINDOWS_EXECUTABLE.test(launchOptions.executablePath);
  const given = cdpLaunch.userDataDir;
  if (windowsBrowser) {
    cdpLaunch.userDataDir = windowsPathFromWslMount(given);
  }
  validateCdpLaunchUserDataDir(cdpLaunch.userDataDir, windowsBrowser, given);
  if (browserName !== 'chromium') {
    throw new Error(
      `--cdp-launch speaks the Chrome DevTools Protocol and is not supported for ${browserName}.`
    );
  }
  if (userDataDir) {
    throw new Error(
      '--user-data-dir has no effect with --cdp-launch, which does not go through ' +
        "Playwright's persistent profile. Use --cdp-launch-user-data-dir instead."
    );
  }
  if (launchOptions.proxy?.username || launchOptions.proxy?.password) {
    // Chrome takes the proxy server on the command line but not the
    // credentials — Playwright answers the 407 itself, which it can only do
    // for a browser it launched. Better to say so than to let every request
    // fail with nothing pointing at the cause.
    throw new Error(
      'Proxy credentials are not supported with --cdp-launch: the browser is launched ' +
        'directly and there is no command line for them. Use a proxy that does not ' +
        'require authentication, or drop --cdp-launch.'
    );
  }
  const ignored = settingsIgnoredByCdpLaunch(config);
  if (ignored.length > 0) {
    throw new Error(
      'These settings have no effect with --cdp-launch, which attaches to the context ' +
        'the browser already has (or makes a bare one with --isolated) instead of ' +
        `creating one with them: ${ignored.join(', ')}. ` +
        'Remove them, or drop --cdp-launch.'
    );
  }
  cdpLaunch.port = validateCdpLaunchPort(cdpLaunch.port);
}

function validateCdpLaunchPort(port: number | undefined): number {
  if (port === undefined) {
    return DEFAULT_CDP_LAUNCH_PORT;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `--cdp-launch-port must be a whole number between 1 and 65535, got ${port}. ` +
        'Port 0 is not usable here: the browser would pick a random port that the ' +
        'server cannot then find.'
    );
  }
  return port;
}
type BrowserParseResult = {
  browserName: 'chromium' | 'firefox' | 'webkit' | undefined;
  channel: string | undefined;
};

function parseBrowserType(browser: string): BrowserParseResult {
  if (isChromiumVariant(browser)) {
    return { browserName: 'chromium', channel: browser };
  }

  if (browser === 'firefox') {
    return { browserName: 'firefox', channel: undefined };
  }

  if (browser === 'webkit') {
    return { browserName: 'webkit', channel: undefined };
  }

  return { browserName: undefined, channel: undefined };
}

export function isChromiumVariant(browser: string): boolean {
  const chromiumVariants = [
    'chrome',
    'chrome-beta',
    'chrome-canary',
    'chrome-dev',
    'chromium',
    'msedge',
    'msedge-beta',
    'msedge-canary',
    'msedge-dev',
  ];

  return chromiumVariants.includes(browser);
}

function createLaunchOptions(
  cliOptions: CLIOptions,
  channel?: string
): LaunchOptions {
  const launchOptions: LaunchOptions = {
    channel,
    executablePath: cliOptions.executablePath,
    headless: cliOptions.headless,
  };

  applySandboxSettings(launchOptions, cliOptions);
  applyProxySettings(launchOptions, cliOptions);

  return launchOptions;
}

function applySandboxSettings(
  launchOptions: LaunchOptions,
  cliOptions: CLIOptions
): void {
  if (cliOptions.sandbox === false) {
    launchOptions.chromiumSandbox = false;
  }
}

function applyProxySettings(
  launchOptions: LaunchOptions,
  cliOptions: CLIOptions
): void {
  if (!cliOptions.proxyServer) {
    return;
  }

  launchOptions.proxy = {
    server: cliOptions.proxyServer,
    ...(cliOptions.proxyBypass && { bypass: cliOptions.proxyBypass }),
  };
}

function createContextOptions(cliOptions: CLIOptions): BrowserContextOptions {
  const contextOptions: BrowserContextOptions = cliOptions.device
    ? devices[cliOptions.device] || {}
    : {};

  applyStorageOptions(contextOptions, cliOptions);
  applyViewportOptions(contextOptions, cliOptions);
  applySecurityOptions(contextOptions, cliOptions);

  return contextOptions;
}

function applyStorageOptions(
  contextOptions: BrowserContextOptions,
  cliOptions: CLIOptions
): void {
  if (cliOptions.storageState) {
    contextOptions.storageState = cliOptions.storageState;
  }
}

function applyViewportOptions(
  contextOptions: BrowserContextOptions,
  cliOptions: CLIOptions
): void {
  if (cliOptions.userAgent) {
    contextOptions.userAgent = cliOptions.userAgent;
  }

  if (cliOptions.viewportSize) {
    contextOptions.viewport = parseViewportSize(cliOptions.viewportSize);
  }
}

function applySecurityOptions(
  contextOptions: BrowserContextOptions,
  cliOptions: CLIOptions
): void {
  if (cliOptions.ignoreHttpsErrors) {
    contextOptions.ignoreHTTPSErrors = true;
  }

  if (cliOptions.blockServiceWorkers) {
    contextOptions.serviceWorkers = 'block';
  }
}

function parseViewportSize(viewportSize: string): {
  width: number;
  height: number;
} {
  try {
    const [width, height] = viewportSize.split(',').map((n) => +n);
    if (Number.isNaN(width) || Number.isNaN(height)) {
      throw new Error('bad values');
    }
    return { width, height };
  } catch {
    // Parse error - invalid format provided
    throw new Error(
      'Invalid viewport size format: use "width,height", for example --viewport-size="800,600"'
    );
  }
}

function validateDeviceAndCDPOptions(cliOptions: CLIOptions): void {
  if (cliOptions.device && cliOptions.cdpEndpoint) {
    throw new Error('Device emulation is not supported with cdpEndpoint.');
  }
  if (cliOptions.device && cliOptions.cdpLaunch) {
    throw new Error('Device emulation is not supported with --cdp-launch.');
  }
}

export function configFromCLIOptions(cliOptions: CLIOptions): Config {
  const browserInfo = getBrowserInfo(cliOptions);
  validateDeviceAndCDPOptions(cliOptions);

  return buildFinalConfig(cliOptions, browserInfo);
}

function buildFinalConfig(
  cliOptions: CLIOptions,
  browserInfo: BrowserParseResult
): Config {
  return assembleConfigFromParts(cliOptions, browserInfo);
}

function assembleConfigFromParts(
  cliOptions: CLIOptions,
  browserInfo: BrowserParseResult
): Config {
  const configParts = createAllConfigParts(cliOptions, browserInfo);
  return mergeAllConfigParts(configParts);
}

function createAllConfigParts(
  cliOptions: CLIOptions,
  browserInfo: BrowserParseResult
) {
  return {
    browserConfig: createBrowserConfig(
      cliOptions,
      browserInfo.browserName,
      browserInfo.channel
    ),
    serverConfig: createServerConfig(cliOptions),
    networkConfig: createNetworkConfig(cliOptions),
    miscConfig: createMiscellaneousConfig(cliOptions),
  };
}

function mergeAllConfigParts(configParts: {
  browserConfig: Pick<Config, 'browser'>;
  serverConfig: Pick<Config, 'server'>;
  networkConfig: Pick<Config, 'network'>;
  miscConfig: Pick<
    Config,
    | 'capabilities'
    | 'saveSession'
    | 'saveTrace'
    | 'outputDir'
    | 'imageResponses'
  >;
}): Config {
  return {
    ...configParts.browserConfig,
    ...configParts.serverConfig,
    ...configParts.networkConfig,
    ...configParts.miscConfig,
  };
}

function getBrowserInfo(cliOptions: CLIOptions): BrowserParseResult {
  return cliOptions.browser
    ? parseBrowserType(cliOptions.browser)
    : { browserName: undefined, channel: undefined };
}

function createMiscellaneousConfig(
  cliOptions: CLIOptions
): Pick<
  Config,
  'capabilities' | 'saveSession' | 'saveTrace' | 'outputDir' | 'imageResponses'
> {
  return {
    capabilities: cliOptions.caps as ToolCapability[],
    saveSession: cliOptions.saveSession,
    saveTrace: cliOptions.saveTrace,
    outputDir: cliOptions.outputDir,
    imageResponses: cliOptions.imageResponses,
  };
}

function createBrowserConfig(
  cliOptions: CLIOptions,
  browserName: 'chromium' | 'firefox' | 'webkit' | undefined,
  channel?: string
): Pick<Config, 'browser'> {
  const browser: Config['browser'] = {
    isolated: cliOptions.isolated,
    userDataDir: cliOptions.userDataDir,
    profile: cliOptions.profile,
    launchOptions: createLaunchOptions(cliOptions, channel),
    contextOptions: createContextOptions(cliOptions),
    cdpEndpoint: cliOptions.cdpEndpoint,
    cdpLaunch: createCdpLaunchConfig(cliOptions),
  };

  // Only include browserName if explicitly provided
  if (browserName !== undefined) {
    browser.browserName = browserName;
  }

  return { browser };
}

/**
 * Build the cdpLaunch node from whatever this one source supplied. Options
 * arrive split across the CLI, the environment and a config file, and each is
 * turned into a Config on its own before they are merged — so this has to emit
 * a partial node rather than insisting one source carries every field. Anything
 * missing is filled in by another source at merge time, and the result is
 * checked once, on the merged config, by validateCdpLaunchConfig.
 */
function createCdpLaunchConfig(
  cliOptions: CLIOptions
): NonNullable<BrowserUserConfig['cdpLaunch']> | undefined {
  const suppliedHere = [
    cliOptions.cdpLaunch,
    cliOptions.cdpLaunchPort,
    cliOptions.cdpLaunchUserDataDir,
    cliOptions.cdpLaunchArg,
    cliOptions.headless,
  ].some((value) => value !== undefined);
  if (!suppliedHere) {
    return;
  }
  return {
    // An explicit `false` is kept, so a later source can switch the mode off.
    // A source that simply says nothing leaves this `undefined`, which the
    // merge drops rather than letting it overrule a source that enabled it.
    enabled: cliOptions.cdpLaunch,
    port: cliOptions.cdpLaunchPort,
    userDataDir: cliOptions.cdpLaunchUserDataDir,
    args: cliOptions.cdpLaunchArg,
    // Explicit intent only. browser.launchOptions.headless carries a default
    // derived from the *local* DISPLAY, which says nothing about a browser we
    // launch across a platform boundary.
    headless: cliOptions.headless,
  };
}

function createServerConfig(cliOptions: CLIOptions): Pick<Config, 'server'> {
  return {
    server: {
      port: cliOptions.port,
      host: cliOptions.host,
    },
  };
}

function createNetworkConfig(cliOptions: CLIOptions): Pick<Config, 'network'> {
  return {
    network: {
      allowedOrigins: cliOptions.allowedOrigins,
      blockedOrigins: cliOptions.blockedOrigins,
      cacheEnabled: cliOptions.enableCache,
    },
  };
}
function configFromEnv(): Config {
  const options = buildEnvOptions();
  return configFromCLIOptions(options);
}

function buildEnvOptions(): CLIOptions {
  const options: CLIOptions = {};
  populateAllOptions(options);
  return options;
}

function populateAllOptions(options: CLIOptions): void {
  populateNetworkOptions(options);
  populateBrowserOptions(options);
  populateDeviceOptions(options);
  populateProxyOptions(options);
  populateOutputOptions(options);
  populateMiscellaneousOptions(options);
}

function populateNetworkOptions(options: CLIOptions): void {
  options.allowedOrigins = semicolonSeparatedList(
    process.env.PLAYWRIGHT_MCP_ALLOWED_ORIGINS
  );
  options.blockedOrigins = semicolonSeparatedList(
    process.env.PLAYWRIGHT_MCP_BLOCKED_ORIGINS
  );
  options.ignoreHttpsErrors = envToBoolean(
    process.env.PLAYWRIGHT_MCP_IGNORE_HTTPS_ERRORS
  );
  options.enableCache = envToBoolean(process.env.PLAYWRIGHT_MCP_CACHE_ENABLED);
  options.host = envToString(process.env.PLAYWRIGHT_MCP_HOST);
  options.port = envToNumber(process.env.PLAYWRIGHT_MCP_PORT);
}

function populateBrowserOptions(options: CLIOptions): void {
  options.browser = envToString(process.env.PLAYWRIGHT_MCP_BROWSER);
  options.executablePath = envToString(
    process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH
  );
  options.headless = envToBoolean(process.env.PLAYWRIGHT_MCP_HEADLESS);
  options.sandbox = envToBoolean(process.env.PLAYWRIGHT_MCP_SANDBOX);
  options.isolated = envToBoolean(process.env.PLAYWRIGHT_MCP_ISOLATED);
  options.blockServiceWorkers = envToBoolean(
    process.env.PLAYWRIGHT_MCP_BLOCK_SERVICE_WORKERS
  );
}

function populateDeviceOptions(options: CLIOptions): void {
  options.device = envToString(process.env.PLAYWRIGHT_MCP_DEVICE);
  options.viewportSize = envToString(process.env.PLAYWRIGHT_MCP_VIEWPORT_SIZE);
  options.userAgent = envToString(process.env.PLAYWRIGHT_MCP_USER_AGENT);
  options.userDataDir = envToString(process.env.PLAYWRIGHT_MCP_USER_DATA_DIR);
  options.profile = envToString(process.env.PLAYWRIGHT_MCP_PROFILE);
  options.storageState = envToString(process.env.PLAYWRIGHT_MCP_STORAGE_STATE);
}

function populateProxyOptions(options: CLIOptions): void {
  options.proxyServer = envToString(process.env.PLAYWRIGHT_MCP_PROXY_SERVER);
  options.proxyBypass = envToString(process.env.PLAYWRIGHT_MCP_PROXY_BYPASS);
}

function populateOutputOptions(options: CLIOptions): void {
  options.outputDir = envToString(process.env.PLAYWRIGHT_MCP_OUTPUT_DIR);
  options.saveTrace = envToBoolean(process.env.PLAYWRIGHT_MCP_SAVE_TRACE);
  if (process.env.PLAYWRIGHT_MCP_IMAGE_RESPONSES === 'omit') {
    options.imageResponses = 'omit';
  }
}

function populateMiscellaneousOptions(options: CLIOptions): void {
  options.caps = commaSeparatedList(process.env.PLAYWRIGHT_MCP_CAPS);
  options.cdpEndpoint = envToString(process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT);
  options.cdpLaunch = envToBoolean(process.env.PLAYWRIGHT_MCP_CDP_LAUNCH);
  options.cdpLaunchPort = envToNumber(
    process.env.PLAYWRIGHT_MCP_CDP_LAUNCH_PORT
  );
  options.cdpLaunchUserDataDir = envToString(
    process.env.PLAYWRIGHT_MCP_CDP_LAUNCH_USER_DATA_DIR
  );
  options.config = envToString(process.env.PLAYWRIGHT_MCP_CONFIG);
}
async function loadConfig(configFile: string | undefined): Promise<Config> {
  if (!configFile) {
    return {};
  }

  try {
    const configContent = await fsPromises.readFile(configFile, 'utf8');
    validateConfigContent(configContent);
    const config = JSON.parse(configContent);
    sanitizeConfigIfNeeded(config);
    return config;
  } catch (error) {
    throw new Error(`Failed to load config file: ${configFile}, ${error}`);
  }
}

function validateConfigContent(configContent: string): void {
  // Validate config file size to prevent DoS
  if (configContent.length > 1024 * 1024) {
    // 1MB limit
    throw new Error('Configuration file too large');
  }

  // Check for dangerous patterns in config content
  if (
    configContent.includes('__proto__') ||
    configContent.includes('constructor')
  ) {
    throw new Error(
      'Configuration file contains potentially dangerous content'
    );
  }
}

function sanitizeConfigIfNeeded(config: unknown): void {
  // Sanitize config object to prevent prototype pollution
  if (config && typeof config === 'object') {
    sanitizeConfigObject(config as Record<string, unknown>);
  }
}

function sanitizeConfigObject(obj: Record<string, unknown>): void {
  if (!obj || typeof obj !== 'object') {
    return;
  }

  // Remove dangerous properties
  const dangerousProps = ['__proto__', 'constructor', 'prototype'];
  for (const prop of dangerousProps) {
    if (prop in obj) {
      delete obj[prop];
    }
  }

  // Recursively sanitize nested objects
  for (const value of Object.values(obj)) {
    if (typeof value === 'object' && value !== null) {
      sanitizeConfigObject(value as Record<string, unknown>);
    }
  }
}
export async function outputFile(
  config: FullConfig,
  rootPath: string | undefined,
  name: string
): Promise<string> {
  const outputDir =
    config.outputDir ??
    (rootPath ? pathJoin(rootPath, '.playwright-mcp') : undefined) ??
    pathJoin(
      tmpdir(),
      'playwright-mcp-output',
      sanitizeForFilePath(new Date().toISOString())
    );
  await fsPromises.mkdir(outputDir, { recursive: true });
  const fileName = sanitizeForFilePath(name);
  return pathJoin(outputDir, fileName);
}
function pickDefined<T extends object>(obj: T | undefined): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj ?? {}).filter(([_, v]) => v !== undefined)
  ) as Partial<T>;
}
function mergeConfig(base: FullConfig, overrides: Config): FullConfig {
  const browser = createMergedBrowserConfig(base, overrides);
  return {
    ...pickDefined(base),
    ...pickDefined(overrides),
    browser,
    network: {
      ...pickDefined(base.network),
      ...pickDefined(overrides.network),
    },
    server: {
      ...pickDefined(base.server),
      ...pickDefined(overrides.server),
    },
  } as FullConfig;
}

function createMergedBrowserConfig(
  base: FullConfig,
  overrides: Config
): FullConfig['browser'] {
  const browser: FullConfig['browser'] = {
    ...pickDefined(base.browser),
    ...pickDefined(overrides.browser),
    browserName:
      overrides.browser?.browserName ?? base.browser?.browserName ?? 'chromium',
    isolated: overrides.browser?.isolated ?? base.browser?.isolated ?? false,
    launchOptions: {
      ...pickDefined(base.browser?.launchOptions),
      ...pickDefined(overrides.browser?.launchOptions),
      ...{ assistantMode: true },
    },
    contextOptions: {
      ...pickDefined(base.browser?.contextOptions),
      ...pickDefined(overrides.browser?.contextOptions),
    },
    cdpLaunch: mergeCdpLaunch(
      base.browser?.cdpLaunch,
      overrides.browser?.cdpLaunch
    ),
  };

  handleNonChromiumChannel(browser);
  return browser;
}

/**
 * Field-wise merge, so enabling the mode in one place and tuning it in another
 * works — `PLAYWRIGHT_MCP_CDP_LAUNCH=true` in an `env` block with the port on
 * the command line, say. A plain spread would drop whichever half came first.
 */
function mergeCdpLaunch(
  base: BrowserUserConfig['cdpLaunch'],
  overrides: BrowserUserConfig['cdpLaunch']
): BrowserUserConfig['cdpLaunch'] {
  if (!(base || overrides)) {
    return;
  }
  return {
    ...pickDefined(base ?? {}),
    ...pickDefined(overrides ?? {}),
  };
}

function handleNonChromiumChannel(browser: FullConfig['browser']): void {
  if (browser.browserName !== 'chromium' && browser.launchOptions) {
    browser.launchOptions.channel = undefined;
  }
}
export function semicolonSeparatedList(
  value: string | undefined
): string[] | undefined {
  if (!value) {
    return;
  }
  return value.split(';').map((v) => v.trim());
}
export function commaSeparatedList(
  value: string | undefined
): string[] | undefined {
  if (!value) {
    return;
  }
  return value.split(',').map((v) => v.trim());
}
function envToNumber(value: string | undefined): number | undefined {
  if (!value) {
    return;
  }
  return +value;
}
function envToBoolean(value: string | undefined): boolean | undefined {
  if (value === 'true' || value === '1') {
    return true;
  }
  if (value === 'false' || value === '0') {
    return false;
  }
}
function envToString(value: string | undefined): string | undefined {
  return value ? value.trim() : undefined;
}
