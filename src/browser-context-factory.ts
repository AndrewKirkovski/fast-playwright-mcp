import {
  closeSync,
  promises as fsPromises,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join as pathJoin } from 'node:path';
import {
  type Browser,
  type BrowserContext,
  type BrowserType,
  chromium,
  firefox,
  webkit,
} from 'playwright';
import { ensureCdpBrowser } from './cdp-launch.js';
import type { FullConfig } from './config.js';
import { DEFAULT_CDP_LAUNCH_PORT, outputFile } from './config.js';
import { createHash } from './utils/guid.js';
import { browserDebug, logUnhandledError, testDebug } from './utils/log.js';
import { registryDirectory } from './utils/playwright-internal.js';

/** What the factories throw in place of Playwright's own "Executable doesn't
 *  exist" error, which is the text a client sees. Exported so the test helper
 *  that skips on a missing browser matches this text and cannot drift from it. */
export const BROWSER_NOT_INSTALLED_MESSAGE =
  'Browser specified in your config is not installed. Either install it (likely) or change the config.';

function getBrowserType(browserName: string): BrowserType {
  switch (browserName) {
    case 'chromium':
      return chromium;
    case 'firefox':
      return firefox;
    case 'webkit':
      return webkit;
    default:
      throw new Error(`Unsupported browser: ${browserName}`);
  }
}

export function contextFactory(config: FullConfig): BrowserContextFactory {
  if (config.browser.remoteEndpoint) {
    return new RemoteContextFactory(config);
  }
  if (config.browser.cdpEndpoint || config.browser.cdpLaunch?.enabled) {
    return new CdpContextFactory(config);
  }
  if (config.browser.isolated) {
    return new IsolatedContextFactory(config);
  }
  return new PersistentContextFactory(config);
}
export type ClientInfo = {
  name?: string;
  version?: string;
  rootPath?: string;
  /** Profile this caller was given last time. A context that is torn down and
   *  lazily recreated asks for the same one back, so a server that fell back to
   *  another profile keeps the state it has been building there. */
  preferredUserDataDir?: string;
};

/** A profile chosen and claimed for one launch. */
type ResolvedProfile = {
  userDataDir: string;
  notice?: string;
};
export interface BrowserContextFactory {
  readonly name: string;
  readonly description: string;
  createContext(
    clientInfo: ClientInfo,
    abortSignal: AbortSignal
  ): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
    /** Something the caller should know about how this context was obtained,
     *  surfaced to the client on the next tool response. */
    notice?: string;
    /** Profile this context runs on, to ask for again on a lazy recreate. */
    userDataDir?: string;
  }>;
}

/** How many numbered profiles a workspace may fall back through before giving
 *  up. Well past any realistic agent fan-out; the cap only stops a runaway. */
const MAX_PROFILE_SLOTS = 16;

const PROFILE_WAIT_STEP_MS = 1000;
/** Waiting on a profile only pays off where the alternative is worse than
 *  waiting. For a named/pinned profile there is no alternative — it is that
 *  directory or an error — so wait long enough to cover a browser shutting down
 *  on a loaded machine. For an unnamed profile a fresh slot is one directory
 *  away, so wait only long enough to catch a teardown that is already underway,
 *  then move on rather than stalling every extra agent behind a live peer. */
const PROFILE_WAIT_PINNED = 15;
const PROFILE_WAIT_FALLBACK = 3;

/** This server's own claim on a profile directory, written before any browser
 *  starts. The engines' own locks cannot be used to decide contention: they
 *  appear up to a second into startup, and Firefox blocks for its whole launch
 *  timeout rather than failing when a profile is taken, so two servers starting
 *  together would both commit before either could see the other. This file is
 *  linked into place atomically, complete with the owner's pid, so exactly one
 *  server wins immediately and never sees a half-written one. Exported for the
 *  tests that plant and inspect claims. */
export const CLAIM_FILE = '.mcp-profile-claim';

/** Take the claim, or report who has it. A claim whose process is gone is a
 *  leftover from a server that was killed, and is cleared rather than honoured
 *  forever. Exported for tests, which need to plant claims a running browser
 *  cannot produce (a dead pid, our own pid). */
export function takeProfileClaim(
  userDataDir: string,
  stalePass = false
): boolean {
  const claimPath = pathJoin(userDataDir, CLAIM_FILE);
  // Build the claim complete, with our pid already in it, then link it into
  // place — link fails if the name exists, so the file another server sees is
  // never a half-written zero-byte one it could mistake for stale. The temp
  // name carries our pid so two servers never collide on it either.
  const tempPath = `${claimPath}.${process.pid}`;
  try {
    const fd = openSync(tempPath, 'w');
    try {
      writeSync(fd, String(process.pid));
    } finally {
      closeSync(fd);
    }
    return linkClaim(tempPath, claimPath, userDataDir, stalePass);
  } finally {
    unlinkQuietly(tempPath);
  }
}

function linkClaim(
  tempPath: string,
  claimPath: string,
  userDataDir: string,
  stalePass: boolean
): boolean {
  try {
    linkSync(tempPath, claimPath);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || stalePass) {
      return false;
    }
    if (readClaimState(claimPath) === 'live') {
      return false;
    }
    return reclaimStaleClaim(claimPath, userDataDir);
  }
}

/** How long a reclaim lock may stand before it is taken to be abandoned by a
 *  server that died during the few milliseconds it is meant to be held. Long on
 *  purpose: taking a lock from a holder that is only frozen, or that two
 *  servers take at once, would let two servers on to one profile, while a lock
 *  that is really abandoned only delays the next reclaim until it expires. */
const RECLAIM_LOCK_EXPIRY_MS = 10 * 60_000;

/** Take over a claim left behind by a dead process. Of the servers that find
 *  the same dead claim, one at a time gets the reclaim lock, and only under it
 *  is the claim checked again and removed. Nothing can put a live claim in the
 *  way meanwhile: an ordinary claim cannot replace an existing file, and every
 *  other reclaimer is waiting on the lock. An earlier version moved the claim
 *  aside first and looked at it afterwards, which left the profile unclaimed
 *  for a moment: a third server could take it, and the live owner moved aside
 *  could not be put back. */
function reclaimStaleClaim(claimPath: string, userDataDir: string): boolean {
  const lockPath = `${claimPath}.reclaim`;
  if (!takeReclaimLock(lockPath)) {
    // Another server is reclaiming; the caller's retry looks again.
    return false;
  }
  try {
    const state = readClaimState(claimPath);
    if (state === 'live') {
      return false;
    }
    // Only a claim that is still there and dead is removed. One that is already
    // gone may have been replaced by a fresh server's by now, and removing by
    // path would delete that live claim.
    if (state === 'dead') {
      unlinkQuietly(claimPath);
    }
    // An ordinary create, not an overwrite: a fresh server may have taken the
    // free name already, and then it has the profile and we lose this round.
    return takeProfileClaim(userDataDir, true);
  } finally {
    unlinkQuietly(lockPath);
  }
}

/** An exclusive create, which either succeeds or fails and never leaves a
 *  half-made lock. */
function takeReclaimLock(lockPath: string): boolean {
  try {
    closeSync(openSync(lockPath, 'wx'));
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      return false;
    }
  }
  try {
    if (Date.now() - statSync(lockPath).mtimeMs < RECLAIM_LOCK_EXPIRY_MS) {
      return false;
    }
    unlinkSync(lockPath);
    closeSync(openSync(lockPath, 'wx'));
    return true;
  } catch {
    return false;
  }
}

type ClaimState = 'live' | 'dead' | 'gone';

/** Whether a claim is held. `gone` and `dead` are both free to take, but only
 *  `dead` is a file that is still there to remove. */
function readClaimState(claimPath: string): ClaimState {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(claimPath, 'utf8').trim(), 10);
  } catch (error: unknown) {
    // Gone between the link failure and this read: already free. Any other
    // failure (a file held open by a scanner, no read permission) says nothing
    // about the owner, and a live claim must not be removed on a guess.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'live';
  }
  // A pid must be a positive integer; process.kill(0)/kill(-n) would target a
  // group and read as "alive", pinning the profile forever.
  if (!Number.isInteger(pid) || pid <= 0) {
    return 'dead';
  }
  try {
    process.kill(pid, 0);
    return 'live';
  } catch (error: unknown) {
    // ESRCH: no such process. EPERM: alive, owned by another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM' ? 'live' : 'dead';
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Never created, or already gone.
  }
}

function releaseProfileClaim(userDataDir: string): void {
  unlinkQuietly(pathJoin(userDataDir, CLAIM_FILE));
}

const UNSAFE_PROFILE_CHARS = /[^a-zA-Z0-9._-]+/g;
const SURROUNDING_DASHES = /^-+|-+$/g;
/** Keep a caller-supplied profile name to one harmless path segment.
 *
 *  Several names clean to the same text — "agent 1" and "agent/1", or two long
 *  names alike in their first 64 characters — so the original is hashed into
 *  the result. Without that, the second agent would collide with the first and
 *  be refused a profile it had explicitly asked for. Trimming the surrounding
 *  dashes is only tidiness; what keeps names clear of the `base--{n}` fallback
 *  directories is their doubled separator. Exported for the test that checks
 *  those guarantees without launching a browser. */
export function sanitizeProfileName(profile: string): string {
  const cleaned = profile
    .replace(UNSAFE_PROFILE_CHARS, '-')
    .slice(0, 64)
    .replace(SURROUNDING_DASHES, '');
  const fingerprint = createHash(profile);
  return cleaned ? `${cleaned}.${fingerprint}` : fingerprint;
}

/** Advice that belongs on anything to do with profile contention, because the
 *  cheapest fix for concurrent agents is not to share a profile at all. */
/** A claim names a bare process id, so one left behind by a killed server stays
 *  in force while an unrelated process holds the same id, which Windows hands
 *  out again quickly. Nothing tells the user that a hidden file is the cause,
 *  so the errors that report a busy profile have to. */
const STALE_CLAIM_ADVICE = `If no other server is using it, a server that was killed may have left a claim behind that an unrelated process is keeping alive by reusing its process id. Delete the ${CLAIM_FILE} file in the profile folder and try again.`;
const MULTI_AGENT_ADVICE =
  'Running several agents against one workspace? Start each server with ' +
  '--isolated (a throwaway profile per server, no contention) or give each one ' +
  '--profile <name> to pin its own persistent profile.';
class BaseContextFactory implements BrowserContextFactory {
  readonly name: string;
  readonly description: string;
  readonly config: FullConfig;
  protected _browserPromise: Promise<Browser> | undefined;
  protected _tracesDir: string | undefined;
  constructor(name: string, description: string, config: FullConfig) {
    this.name = name;
    this.description = description;
    this.config = config;
  }
  protected _obtainBrowser(): Promise<Browser> {
    if (this._browserPromise) {
      return this._browserPromise;
    }
    testDebug(`obtain browser (${this.name})`);
    this._browserPromise = this._doObtainBrowser();
    this._browserPromise
      .then((browser) => {
        browser.on('disconnected', () => {
          this._browserPromise = undefined;
        });
      })
      .catch((error) => {
        browserDebug('Browser connection failed:', error);
        this._browserPromise = undefined;
      });
    return this._browserPromise;
  }
  protected _doObtainBrowser(): Promise<Browser> {
    throw new Error('Not implemented');
  }
  async createContext(clientInfo: ClientInfo): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
  }> {
    if (this.config.saveTrace) {
      this._tracesDir = await outputFile(
        this.config,
        clientInfo.rootPath,
        `traces-${Date.now()}`
      );
    }
    testDebug(`create browser context (${this.name})`);
    const browser = await this._obtainBrowser();
    const browserContext = await this._doCreateContext(browser);
    return {
      browserContext,
      close: () => this._closeBrowserContext(browserContext, browser),
    };
  }
  protected _doCreateContext(_browser: Browser): Promise<BrowserContext> {
    throw new Error('Not implemented');
  }
  private async _closeBrowserContext(
    browserContext: BrowserContext,
    browser: Browser
  ) {
    testDebug(`close browser context (${this.name})`);
    if (browser.contexts().length === 1) {
      this._browserPromise = undefined;
    }
    await browserContext.close().catch(logUnhandledError);
    if (browser.contexts().length === 0) {
      testDebug(`close browser (${this.name})`);
      await browser.close().catch(logUnhandledError);
    }
  }
}
class IsolatedContextFactory extends BaseContextFactory {
  constructor(config: FullConfig) {
    super('isolated', 'Create a new isolated browser context', config);
  }
  protected override async _doObtainBrowser(): Promise<Browser> {
    await injectCdpPort(this.config.browser);
    const browserType = getBrowserType(this.config.browser.browserName);
    return browserType
      .launch({
        tracesDir: this._tracesDir,
        ...this.config.browser.launchOptions,
        handleSIGINT: false,
        handleSIGTERM: false,
      })
      .catch((error) => {
        if (error.message.includes("Executable doesn't exist")) {
          throw new Error(BROWSER_NOT_INSTALLED_MESSAGE);
        }
        throw error;
      });
  }
  protected override _doCreateContext(
    browser: Browser
  ): Promise<BrowserContext> {
    return browser.newContext(this.config.browser.contextOptions);
  }
}
/**
 * Playwright normally turns these launch options into browser flags itself. We
 * spawn the browser, so anything not translated here silently does nothing —
 * proxied traffic would go direct, a sandbox opt-out would not apply.
 */
function browserFlagsFromLaunchOptions(
  launchOptions: FullConfig['browser']['launchOptions'] | undefined
): string[] {
  const flags: string[] = [];
  if (launchOptions?.proxy?.server) {
    flags.push(`--proxy-server=${launchOptions.proxy.server}`);
    // Playwright appends <-loopback> whenever it proxies, cancelling Chrome's
    // built-in implicit bypass of localhost. Without it a proxy configured here
    // would quietly not see loopback traffic that the same options do proxy
    // under Playwright's own launcher.
    const bypass = [launchOptions.proxy.bypass, '<-loopback>']
      .filter(Boolean)
      .join(',');
    flags.push(`--proxy-bypass-list=${bypass}`);
  }
  if (launchOptions?.chromiumSandbox === false) {
    flags.push('--no-sandbox');
  }
  if (launchOptions?.args?.length) {
    flags.push(...launchOptions.args);
  }
  return flags;
}

class CdpContextFactory extends BaseContextFactory {
  constructor(config: FullConfig) {
    super('cdp', 'Connect to a browser over CDP', config);
  }
  protected override async _doObtainBrowser(): Promise<Browser> {
    const endpoint = await this._resolveEndpoint();
    return await chromium.connectOverCDP(endpoint);
  }

  /**
   * With --cdp-launch we own browser startup, so the endpoint only exists once
   * we have spawned the browser. Doing it here rather than at server start
   * keeps the launch lazy: no browser window appears until a tool actually
   * needs one, and a browser left over from a previous run is reused.
   */
  private async _resolveEndpoint(): Promise<string> {
    const { cdpLaunch, cdpEndpoint, launchOptions } = this.config.browser;
    if (!cdpLaunch?.enabled) {
      return cdpEndpoint as string;
    }

    const executablePath = launchOptions?.executablePath;
    if (!executablePath) {
      throw new Error(
        'cdpLaunch requires browser.launchOptions.executablePath (--executable-path).'
      );
    }
    if (!cdpLaunch.userDataDir) {
      throw new Error(
        'cdpLaunch requires a dedicated userDataDir (--cdp-launch-user-data-dir).'
      );
    }

    return await ensureCdpBrowser({
      executablePath,
      port: cdpLaunch.port ?? DEFAULT_CDP_LAUNCH_PORT,
      userDataDir: cdpLaunch.userDataDir,
      // Explicit intent only — launchOptions.headless carries a default derived
      // from the local DISPLAY, which says nothing about a browser launched on
      // the other side of a platform boundary.
      headless: cdpLaunch.headless,
      args: [
        ...browserFlagsFromLaunchOptions(launchOptions),
        ...(cdpLaunch.args ?? []),
      ],
    });
  }
  protected override async _doCreateContext(
    browser: Browser
  ): Promise<BrowserContext> {
    return this.config.browser.isolated
      ? await browser.newContext()
      : browser.contexts()[0];
  }
}
class RemoteContextFactory extends BaseContextFactory {
  constructor(config: FullConfig) {
    super('remote', 'Connect to a browser using a remote endpoint', config);
  }
  protected override _doObtainBrowser(): Promise<Browser> {
    const url = new URL(this.config.browser.remoteEndpoint as string);
    url.searchParams.set('browser', this.config.browser.browserName);
    if (this.config.browser.launchOptions) {
      url.searchParams.set(
        'launch-options',
        JSON.stringify(this.config.browser.launchOptions)
      );
    }
    return getBrowserType(this.config.browser.browserName).connect(String(url));
  }
  protected override _doCreateContext(
    browser: Browser
  ): Promise<BrowserContext> {
    return browser.newContext();
  }
}
class PersistentContextFactory implements BrowserContextFactory {
  readonly config: FullConfig;
  readonly name = 'persistent';
  readonly description = 'Create a new persistent browser context';
  private readonly _userDataDirs = new Set<string>();
  constructor(config: FullConfig) {
    this.config = config;
  }
  async createContext(
    clientInfo: ClientInfo,
    abortSignal?: AbortSignal
  ): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
    notice?: string;
    userDataDir?: string;
  }> {
    await injectCdpPort(this.config.browser);
    testDebug('create browser context (persistent)');
    const signal = abortSignal ?? new AbortController().signal;
    const resolved = await this._resolveUserDataDir(clientInfo, signal);
    // The profile is claimed now, so anything that throws before _launch takes
    // over its release has to hand it back or the claim leaks for the process
    // lifetime.
    try {
      const tracesDir = this.config.saveTrace
        ? await outputFile(
            this.config,
            clientInfo.rootPath,
            `traces-${Date.now()}`
          )
        : undefined;
      return await this._launch(resolved, tracesDir);
    } catch (error) {
      this._release(resolved.userDataDir);
      throw error;
    }
  }
  /** Launch on the profile already claimed by _resolveUserDataDir. The failure
   *  is reported as it happened, never inferred as contention and quietly moved
   *  around: guessing costs the caller its logins every time the guess is wrong,
   *  and a slow cold start is enough to make it wrong. The caller releases the
   *  claim on any throw. */
  private async _launch(
    resolved: ResolvedProfile,
    tracesDir: string | undefined
  ): Promise<{
    browserContext: BrowserContext;
    close: () => Promise<void>;
    notice?: string;
    userDataDir: string;
  }> {
    const { userDataDir, notice } = resolved;
    const browserType = getBrowserType(this.config.browser.browserName);
    try {
      const browserContext = await browserType.launchPersistentContext(
        userDataDir,
        {
          tracesDir,
          ...this.config.browser.launchOptions,
          ...this.config.browser.contextOptions,
          handleSIGINT: false,
          handleSIGTERM: false,
        }
      );
      const close = () =>
        this._closeBrowserContext(browserContext, userDataDir);
      return { browserContext, close, notice, userDataDir };
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.message.includes("Executable doesn't exist")
      ) {
        throw new Error(BROWSER_NOT_INSTALLED_MESSAGE);
      }
      if (
        error instanceof Error &&
        (error.message.includes('ProcessSingleton') ||
          error.message.includes('exitCode=21'))
      ) {
        // A browser outside this server's control took the profile between the
        // claim and the launch — a browser the operator opened themselves, say.
        throw new Error(
          `Browser is already in use for ${userDataDir}. ${MULTI_AGENT_ADVICE} ${STALE_CLAIM_ADVICE}`
        );
      }
      throw error;
    }
  }
  private async _closeBrowserContext(
    browserContext: BrowserContext,
    userDataDir: string
  ) {
    testDebug('close browser context (persistent)');
    // Hold the profile until the browser has finished writing to it. Releasing
    // earlier would let another server claim and launch on it mid-shutdown, and
    // on WebKit — which keeps no lock of its own — nothing else would catch the
    // overlap. A reconnecting client of this same session waits out the close
    // through _waitAndClaim rather than racing it.
    await browserContext.close().catch((error) => {
      browserDebug('Failed to close browser context:', error);
    });
    this._release(userDataDir);
    testDebug('close browser context complete (persistent)');
  }
  /** Pick, and claim, the profile directory to launch against.
   *
   *  A directory the operator named — `--user-data-dir`, or `--profile` — is
   *  used as given: they asked for that profile, so silently handing them a
   *  different one would lose the state they wanted. An unnamed profile is
   *  shared by every server in the workspace, so rather than failing it walks to
   *  the next free numbered profile and says so.
   *
   *  Contention is settled here, before any browser starts, and never inferred
   *  from a launch failure afterwards. Launching into a profile another browser
   *  holds is expensive to get wrong in both directions: Chromium's
   *  ProcessSingleton IPC deflects into the neighbour and opens a stray tab
   *  there, and Firefox does not fail at all but blocks for its entire launch
   *  timeout. */
  private async _resolveUserDataDir(
    clientInfo: ClientInfo,
    signal: AbortSignal
  ): Promise<ResolvedProfile> {
    const configured = this.config.browser.userDataDir;
    if (configured) {
      return {
        userDataDir: await this._claimPinned(configured, 'userDataDir', signal),
      };
    }
    const profile = this.config.browser.profile;
    const base = await this._createUserDataDir(clientInfo.rootPath, profile);
    if (profile) {
      return { userDataDir: await this._claimPinned(base, 'profile', signal) };
    }
    // Go back to the profile this caller was using before its context was torn
    // down. Falling back to the workspace default instead would quietly strand
    // whatever it signed into on the profile it was moved to. Its own close
    // holds the profile until it finishes, so wait for that rather than racing.
    const previous = clientInfo.preferredUserDataDir;
    if (
      previous &&
      previous !== base &&
      (await this._waitAndClaim(previous, PROFILE_WAIT_FALLBACK, signal))
    ) {
      return { userDataDir: previous };
    }
    // It could not be reclaimed, so whichever profile it gets now is a
    // different one and the state it built up is not there. That is the move
    // worth reporting, wherever it lands.
    const lost = previous && previous !== base ? previous : undefined;
    // A short wait catches a teardown that is already underway; a live peer
    // holding the base is not worth waiting on when a fresh slot is one
    // directory away.
    if (
      !this._userDataDirs.has(base) &&
      (await this._waitAndClaim(base, PROFILE_WAIT_FALLBACK, signal))
    ) {
      return {
        userDataDir: base,
        notice: lost && this._movedOnNotice(lost, base),
      };
    }
    const slot = await this._claimFreeSlot(base);
    return {
      ...slot,
      notice: lost ? this._movedOnNotice(lost, slot.userDataDir) : slot.notice,
    };
  }
  private _movedOnNotice(lost: string, landed: string): string {
    return (
      `This session was using the browser profile ${lost}, which has since been ` +
      `taken by another server, so it has moved to ${landed}. Anything it was ` +
      'signed into on the old profile is not available here. ' +
      MULTI_AGENT_ADVICE
    );
  }
  /** Record a directory as taken by this server, so a concurrent client of the
   *  same server does not pick it. */
  private _claim(userDataDir: string): void {
    this._userDataDirs.add(userDataDir);
    testDebug('lock user data dir', userDataDir);
  }
  /** Give a directory back, in memory and on disk, so another server — or this
   *  one, later — can take it. */
  private _release(userDataDir: string): void {
    this._userDataDirs.delete(userDataDir);
    releaseProfileClaim(userDataDir);
    testDebug('release user data dir', userDataDir);
  }
  /** Is this directory free, and can this server have it? Three things have to
   *  hold, and taking the claim in the same step is what makes the answer
   *  binding rather than a guess that expires:
   *
   *  - no client of this server already has it;
   *  - no browser outside this server is running on it, which its own lock file
   *    reports for the engines that write one;
   *  - no other server has claimed it, which our claim file settles atomically
   *    even when both servers are still starting up.
   */
  private _claimIfFree(userDataDir: string): boolean {
    if (
      this._userDataDirs.has(userDataDir) ||
      isProfileLocked(userDataDir, this.config.browser.browserName)
    ) {
      return false;
    }
    // The directory has to exist before a claim can be written into it.
    mkdirSync(userDataDir, { recursive: true });
    if (!takeProfileClaim(userDataDir)) {
      return false;
    }
    this._claim(userDataDir);
    return true;
  }
  /** Give a directory time to come free before deciding it is taken. A browser
   *  on its way out — the previous client of this server, or an agent that just
   *  restarted — releases it shortly after the client disconnects, and catching
   *  that is better than moving to another profile. A disconnecting client can
   *  cut the wait short through the abort signal. */
  private _waitAndClaim(
    userDataDir: string,
    attempts: number,
    signal: AbortSignal
  ): Promise<boolean> {
    // Recursive rather than a loop, to satisfy the no-await-in-loop rule.
    const attempt = async (remaining: number): Promise<boolean> => {
      if (this._claimIfFree(userDataDir)) {
        return true;
      }
      if (remaining <= 1 || signal.aborted) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, PROFILE_WAIT_STEP_MS));
      return await attempt(remaining - 1);
    };
    return attempt(attempts);
  }
  /** Walk the numbered profiles beside `base` and take the first free one. */
  private async _claimFreeSlot(
    base: string
  ): Promise<{ userDataDir: string; notice: string }> {
    const trySlot = async (
      slot: number
    ): Promise<{ userDataDir: string; notice: string }> => {
      if (slot > MAX_PROFILE_SLOTS) {
        throw new Error(
          `Every profile from ${base} to ${base}--${MAX_PROFILE_SLOTS} is already in use. ${MULTI_AGENT_ADVICE} ${STALE_CLAIM_ADVICE}`
        );
      }
      // Double dash: sanitizeProfileName trims leading dashes, so no --profile
      // name can ever produce this directory. `--profile 2` and fallback slot 2
      // would otherwise be the same directory, and the named agent — which is
      // promised never to contend — would be the one that fails.
      const candidate = `${base}--${slot}`;
      // No waiting here, unlike the base profile: the point of a slot is to be
      // free right now, and there is always another number to try.
      // _claimIfFree creates the directory before writing its claim into it.
      if (!this._claimIfFree(candidate)) {
        return await trySlot(slot + 1);
      }
      return {
        userDataDir: candidate,
        notice:
          `The default browser profile for this workspace (${base}) is in use by ` +
          `another server, so this one started on ${candidate} instead. It is a ` +
          'separate profile: logins and cookies from the other one are not here, ' +
          `and which server gets which profile can change between runs. ${MULTI_AGENT_ADVICE}`,
      };
    };
    return await trySlot(2);
  }
  /** Take a directory the operator named. It is never swapped for another, so
   *  once the wait is out the only outcomes are "yours" or an error saying who
   *  has it. */
  private async _claimPinned(
    userDataDir: string,
    source: string,
    signal: AbortSignal
  ): Promise<string> {
    if (await this._waitAndClaim(userDataDir, PROFILE_WAIT_PINNED, signal)) {
      return userDataDir;
    }
    throw new Error(
      `Browser is already in use for ${userDataDir}, which this server was told to use via ${source}. ${MULTI_AGENT_ADVICE} ${STALE_CLAIM_ADVICE}`
    );
  }
  private async _createUserDataDir(
    rootPath: string | undefined,
    profile?: string
  ) {
    const dir = process.env.PWMCP_PROFILES_DIR_FOR_TEST ?? registryDirectory;
    const browserToken =
      this.config.browser.launchOptions?.channel ??
      this.config.browser?.browserName;
    // Always hash a per-workspace token so different Claude Code sessions
    // (or any MCP client) in different project directories get isolated
    // profiles. If the client does not pass rootPath, fall back to the
    // server process cwd — still deterministic per workspace, and avoids
    // the previous collision where rootPath-less clients all collapsed
    // onto a single shared `mcp-chrome` profile.
    const rootPathToken = `-${createHash(rootPath ?? process.cwd())}`;
    // A named profile is part of the directory name, so two agents in one
    // workspace can hold separate persistent profiles at the same time.
    const profileToken = profile ? `-${sanitizeProfileName(profile)}` : '';
    const result = pathJoin(
      dir,
      `mcp-${browserToken}${rootPathToken}${profileToken}`
    );
    await fsPromises.mkdir(result, { recursive: true });
    return result;
  }
}

// Ported from upstream:
// microsoft/playwright packages/playwright-core/src/tools/mcp/browserFactory.ts
// (isProfileLocked). Used to detect a locked user data dir BEFORE invoking
// Chromium, so we never trigger ProcessSingleton deflection into a neighbour
// browser. The retry loop upstream pairs with it lives in
// PersistentContextFactory._waitAndClaim, which also has to consider the
// directories this server has already handed out.
/** Is a browser of this engine currently running on this profile?
 *
 *  Both engines that lock a profile do it the same two ways: a file held open
 *  on Windows, where an ordinary open fails because the owner opened it with no
 *  sharing, and a symlink naming the owning process on POSIX, where the real
 *  lock is an advisory `fcntl` an ordinary open cannot see. Only the file names
 *  differ. WebKit takes no lock and does not refuse a profile another WebKit is
 *  using, so across processes there is nothing to detect; a session's own
 *  clients are still separated by the claim record. */
export function isProfileLocked(
  userDataDir: string,
  browserName: string
): boolean {
  const lock = PROFILE_LOCKS[browserName];
  if (!lock) {
    return false;
  }
  if (process.platform === 'win32') {
    return isFileHeld(pathJoin(userDataDir, lock.windows));
  }
  return isOwnerAlive(pathJoin(userDataDir, lock.posix), lock.pidSeparator);
}

/** Where each engine records that it holds a profile, and how the POSIX symlink
 *  target ends: Chromium writes `<host>-<pid>`, Firefox `<ip-address>:+<pid>`. */
const PROFILE_LOCKS: Record<
  string,
  { windows: string; posix: string; pidSeparator: string }
> = {
  chromium: { windows: 'lockfile', posix: 'SingletonLock', pidSeparator: '-' },
  firefox: { windows: 'parent.lock', posix: 'lock', pidSeparator: '+' },
};

/** Whether the process named by a lock symlink is still running. A dangling or
 *  unparsable link is a leftover from a browser that did not clean up. */
function isOwnerAlive(lockPath: string, pidSeparator: string): boolean {
  try {
    const target = readlinkSync(lockPath);
    const pid = Number.parseInt(target.split(pidSeparator).pop() ?? '', 10);
    if (Number.isNaN(pid)) {
      return false;
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether another process holds this file open. A file that is not there at
 *  all means no browser has ever run on the profile. */
function isFileHeld(lockPath: string): boolean {
  try {
    closeSync(openSync(lockPath, 'r+'));
    return false;
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}
async function injectCdpPort(browserConfig: FullConfig['browser']) {
  if (browserConfig.browserName === 'chromium') {
    (browserConfig.launchOptions as { cdpPort?: number }).cdpPort =
      await findFreePort();
  }
}
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}
