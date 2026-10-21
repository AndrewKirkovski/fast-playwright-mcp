import type * as playwright from 'playwright';
import type * as actions from './actions.js';
import { BatchExecutor } from './batch/batch-executor.js';
import type {
  BrowserContextFactory,
  ClientInfo,
} from './browser-context-factory.js';
import type { FullConfig } from './config.js';
import { outputFile } from './config.js';
import type { SessionLog } from './session-log.js';
import { Tab } from './tab.js';
import type { Tool } from './tools/tool.js';
import type { BatchContext } from './types/batch.js';
import { contextDebug, logUnhandledError, testDebug } from './utils/log.js';

type ContextOptions = {
  tools: Tool[];
  config: FullConfig;
  browserContextFactory: BrowserContextFactory;
  sessionLog: SessionLog | undefined;
  clientInfo: ClientInfo;
};
export type RouteEntry = {
  pattern: string;
  abort?: boolean;
  abortErrorCode?: string;
  status?: number;
  body?: string;
  contentType?: string;
  responseHeaders?: Record<string, string>;
  modifyResponse?: boolean;
  addHeaders?: Record<string, string>;
  removeHeaders?: string[];
  handler: (route: playwright.Route) => Promise<void>;
};

/** CDP network throttling profile (bytes/sec, ms). Chromium-only. */
export type NetworkConditions = {
  downloadThroughput: number;
  uploadThroughput: number;
  latency: number;
};

/** Factory name of a context supplied by an embedder through createConnection;
 *  see SimpleBrowserContextFactory in index.ts. */
const CALLER_SUPPLIED_FACTORY = 'custom';

/** Takes back one change that setup made to a browser context. */
type Undo = () => Promise<void>;

/** Wait for every promise to settle before failing with the first rejection.
 *  `Promise.all` fails at once while the rest are still running, so a rollback
 *  after it would miss whatever they went on to register. */
async function settleAll(promises: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason instanceof Error
        ? result.reason
        : new Error(String(result.reason));
    }
  }
}
// Top-level regex literals (Biome: declare regex at top level).
const REGEX_SPECIAL_CHARS = /[.+?^${}()|[\]\\]/g;
const GLOB_STAR = /\*/g;
/** Build a host matcher for an origin pattern, mirroring the `*://${origin}/**`
 *  globs used in _setupRequestInterception (`*` matches any chars except `/`).
 *  Origins are operator-supplied (CLI/env), so dynamic RegExp is safe here. */
function originHostRegExp(origin: string): RegExp {
  const escaped = origin
    .replace(REGEX_SPECIAL_CHARS, '\\$&')
    .replace(GLOB_STAR, '[^/]*');
  return new RegExp(`^${escaped}$`);
}
export class Context {
  readonly tools: Tool[];
  readonly config: FullConfig;
  readonly sessionLog: SessionLog | undefined;
  readonly options: ContextOptions;
  private _browserContextPromise:
    | Promise<{
        browserContext: playwright.BrowserContext;
        close: () => Promise<void>;
      }>
    | undefined;
  private readonly _browserContextFactory: BrowserContextFactory;
  private readonly _tabs: Tab[] = [];
  private readonly _routes: RouteEntry[] = [];
  private _interactiveTracing = false;
  private _offline = false;
  // CDP-backed network state (Chromium-only). Persisted on the Context so it
  // survives the tab-close -> lazy-recreate cycle and applies to new pages.
  // Seeded from config: the HTTP cache is disabled unless network.cacheEnabled.
  private _cacheDisabled: boolean;
  private _networkConditions: NetworkConditions | undefined;
  private readonly _cdpSessions = new WeakMap<
    playwright.Page,
    Promise<playwright.CDPSession>
  >();
  private readonly _cdpUnavailablePages = new WeakSet<playwright.Page>();
  // Serialized CDP network state each page last accepted, so the re-application
  // that every navigate/snapshot triggers costs nothing once it has landed.
  private readonly _appliedCdpState = new WeakMap<playwright.Page, string>();
  // The engine actually behind the browser context, which beats the configured
  // name when a caller supplies its own context through createConnection().
  private _browserNameInUse: string | undefined;
  // Whether the no-cache fallback headers are on the context in use.
  private _cacheHeadersApplied = false;
  // Things the client should know about how the browser was obtained, drained
  // into the next tool response.
  private readonly _pendingNotices: string[] = [];
  // Profile the browser was launched on, asked for again when the context is
  // torn down and lazily recreated so the session keeps its state.
  private _userDataDir: string | undefined;
  private _currentTab: Tab | undefined;
  private readonly _clientInfo: ClientInfo;
  private _batchExecutor: BatchExecutor | undefined;
  private static readonly _allContexts: Set<Context> = new Set();
  private _closeBrowserContextPromise: Promise<void> | undefined;
  private _isRunningTool = false;
  private readonly _abortController = new AbortController();
  batchContext?: BatchContext;
  constructor(options: ContextOptions) {
    this.tools = options.tools;
    this.config = options.config;
    this.sessionLog = options.sessionLog;
    this.options = options;
    this._browserContextFactory = options.browserContextFactory;
    this._clientInfo = options.clientInfo;
    this._cacheDisabled = !this._configuredCacheEnabled();
    testDebug('create context');
    Context._allContexts.add(this);
  }
  static async disposeAll() {
    await Promise.all(
      [...Context._allContexts].map((context) => context.dispose())
    );
  }
  tabs(): Tab[] {
    return this._tabs;
  }
  currentTab(): Tab | undefined {
    return this._currentTab;
  }
  currentTabOrDie(): Tab {
    if (!this._currentTab) {
      throw new Error(
        'No open pages available. Use the "browser_navigate" tool to navigate to a page first.'
      );
    }
    return this._currentTab;
  }
  async newTab(): Promise<Tab> {
    contextDebug('Creating new tab');
    const { browserContext } = await this._ensureBrowserContext();
    const page = await browserContext.newPage();
    const tab = this._tabs.find((t) => t.page === page);
    if (!tab) {
      throw new Error('Failed to create tab: tab not found after creation');
    }
    this._currentTab = tab;
    // Apply CDP network state before returning (the _onPageCreated hook also
    // fires it, but unawaited) so a navigate on this fresh tab is deterministically
    // throttled / cache-disabled. Re-sending is idempotent.
    await this._reapplyCdpNetworkState(page);
    contextDebug('New tab created successfully');
    return this._currentTab;
  }
  async selectTab(index: number) {
    const tab = this._tabs[index];
    if (!tab) {
      throw new Error(`Tab ${index} not found`);
    }
    await tab.page.bringToFront();
    this._currentTab = tab;
    return tab;
  }
  async ensureTab(): Promise<Tab> {
    const { browserContext } = await this._ensureBrowserContext();
    if (!this._currentTab) {
      await browserContext.newPage();
    }
    if (!this._currentTab) {
      throw new Error(
        'Failed to ensure tab: current tab is null after creating page'
      );
    }
    await this._reapplyCdpNetworkState(this._currentTab.page);
    return this._currentTab;
  }
  async ensureBrowserContext(): Promise<playwright.BrowserContext> {
    const { browserContext } = await this._ensureBrowserContext();
    return browserContext;
  }
  async addRoute(entry: RouteEntry): Promise<void> {
    const browserContext = await this.ensureBrowserContext();
    await browserContext.route(entry.pattern, entry.handler);
    this._routes.push(entry);
  }
  routes(): RouteEntry[] {
    return this._routes;
  }
  async removeRoute(pattern?: string): Promise<number> {
    const toRemove = pattern
      ? this._routes.filter((r) => r.pattern === pattern)
      : this._routes.slice();
    // Only unroute on a live context; if it was torn down the routes are already
    // gone — just reconcile the in-memory registry (avoids recreating a context).
    if (this._browserContextPromise && toRemove.length > 0) {
      const browserContext = await this.ensureBrowserContext();
      await Promise.all(
        toRemove.map((entry) =>
          browserContext.unroute(entry.pattern, entry.handler)
        )
      );
    }
    const keep = pattern
      ? this._routes.filter((r) => r.pattern !== pattern)
      : [];
    this._routes.length = 0;
    this._routes.push(...keep);
    return toRemove.length;
  }
  async setOffline(offline: boolean): Promise<void> {
    this._offline = offline;
    const browserContext = await this.ensureBrowserContext();
    await browserContext.setOffline(offline);
  }
  /** Enable/disable the HTTP cache via CDP (Chromium-only). */
  async setCacheEnabled(enabled: boolean): Promise<void> {
    await this._assertCdpNetworkControl();
    const previous = this._cacheDisabled;
    this._cacheDisabled = !enabled;
    await this._applyOrRollback(() => {
      this._cacheDisabled = previous;
    });
  }
  /** Whether the HTTP cache is currently enabled. */
  isCacheEnabled(): boolean {
    return !this._cacheDisabled;
  }
  /** How this session controls the HTTP cache: over CDP on Chromium, through the
   *  no-cache request headers config.ts put in contextOptions on Firefox, and not
   *  at all on WebKit, which ignores those headers. Reports 'headers' only once a
   *  context has actually received them, so it never describes a mechanism that
   *  is not running. */
  cacheControl(): 'cdp' | 'headers' | 'none' {
    if (this._isChromium()) {
      return 'cdp';
    }
    // Before a context exists there is nothing to have applied them to, so
    // report the mechanism the next one will get rather than "no control".
    const active = this._browserContextPromise
      ? this._cacheHeadersApplied
      : this._cacheFallbackWillApply();
    return active ? 'headers' : 'none';
  }
  /** Whether this session gets the no-cache fallback headers: config.ts injects
   *  them for Firefox with the cache off, and _applyCacheHeaderFallback puts them
   *  on every context except one the caller owns. */
  private _cacheFallbackWillApply(): boolean {
    return (
      this.config.browser.browserName === 'firefox' &&
      !this._configuredCacheEnabled() &&
      this._browserContextFactory.name !== CALLER_SUPPLIED_FACTORY
    );
  }
  /** Set (or clear, with `undefined`) network throttling via CDP (Chromium-only). */
  async setNetworkConditions(
    conditions: NetworkConditions | undefined
  ): Promise<void> {
    await this._assertCdpNetworkControl();
    const previous = this._networkConditions;
    this._networkConditions = conditions;
    await this._applyOrRollback(() => {
      this._networkConditions = previous;
    });
  }
  /** Push a cache/throttle change the caller just made, putting the previous
   *  state back if the browser refuses it — a connection that cannot open a CDP
   *  session (the extension bridge) would otherwise leave the getters, and the
   *  state new pages inherit, describing something nothing ever accepted. Pages
   *  that did accept the change reconcile on their next re-application. */
  private async _applyOrRollback(revert: () => void): Promise<void> {
    try {
      await this._applyCdpNetworkStateToAllPages();
    } catch (error) {
      revert();
      throw error;
    }
  }
  /** Refuse cache/throttle control on an engine that cannot do it, before the
   *  caller changes any state. Reachable only when the configured browser name
   *  that gated tool registration disagrees with the context actually in use. */
  private async _assertCdpNetworkControl(): Promise<void> {
    await this.ensureBrowserContext();
    if (!this._isChromium()) {
      throw new Error(
        'Cache and throttle control are Chromium-only; this session is running ' +
          `${this._browserNameInUse ?? this.config.browser.browserName}.`
      );
    }
  }
  /** Whether a request URL must be blocked under the configured
   *  allowed/blocked-origins policy. Mirrors `_setupRequestInterception` so
   *  tools that fetch server-side (browser_route modifyResponse) can't bypass
   *  the route-based origin guard. */
  isRequestBlockedByPolicy(url: string): boolean {
    const allowed = this.config.network?.allowedOrigins;
    const blocked = this.config.network?.blockedOrigins;
    if (!(allowed?.length || blocked?.length)) {
      return false;
    }
    let host: string;
    try {
      host = new URL(url).host;
    } catch {
      // Unparseable URL — let Playwright's own handling deal with it.
      return false;
    }
    const matchesAny = (origins: string[] | undefined): boolean =>
      origins?.some((origin) => originHostRegExp(origin).test(host)) ?? false;
    if (matchesAny(blocked)) {
      return true;
    }
    // When an allow-list is set, anything not on it is blocked (default-deny).
    if (allowed?.length) {
      return !matchesAny(allowed);
    }
    return false;
  }
  /** Clear all network customizations: routes, cache override, throttling, and
   *  offline. The cache goes back to the configured session default, not to
   *  "enabled". Useful because cache/throttle/offline persist across the
   *  tab-close -> lazy-recreate cycle.
   *
   *  Returns false when the browser would not accept the cache/throttle part, so
   *  the caller can avoid claiming a state the browser is not actually in. */
  async resetNetwork(): Promise<boolean> {
    this._cacheDisabled = !this._configuredCacheEnabled();
    this._networkConditions = undefined;
    this._offline = false;
    await this.removeRoute();
    // Don't spin up a torn-down context just to reset it; cleared flags above
    // already take effect on the next lazy-recreate.
    if (!this._browserContextPromise) {
      return true;
    }
    const browserContext = await this.ensureBrowserContext();
    await browserContext.setOffline(false);
    // Push the reset state (configured cache default, no throttle) to every page,
    // forced: this is the tool people reach for when the network state looks
    // wrong, so it also retries pages an earlier push could not reach. Still
    // best-effort — a reset that cleared routes and offline must not fail
    // outright because a CDP session could not be opened; it reports the
    // shortfall instead.
    const applied = await Promise.all(
      browserContext
        .pages()
        .map((page) => this._reapplyCdpNetworkState(page, true))
    );
    return applied.every(Boolean);
  }
  /** The session default for the HTTP cache: off unless `network.cacheEnabled`. */
  private _configuredCacheEnabled(): boolean {
    return this.config.network?.cacheEnabled ?? false;
  }
  /** Whether the browser in use speaks CDP. The CDP calls behind the cache and
   *  throttle state have no Firefox/WebKit equivalent; the cache default is
   *  applied there through no-cache request headers instead (see config.ts). */
  private _isChromium(): boolean {
    return (
      (this._browserNameInUse ?? this.config.browser.browserName) === 'chromium'
    );
  }
  /** True when per-page CDP network state (cache off / throttle) is active and
   *  must be (re)applied to new/recreated pages. */
  private _hasCdpNetworkState(): boolean {
    return (
      this._isChromium() &&
      (this._cacheDisabled || this._networkConditions !== undefined)
    );
  }
  /** (Re)apply the current CDP network state to a page, before navigating it or
   *  as soon as it appears.
   *  Best-effort by design: this is upkeep for state that was already accepted,
   *  and a Chromium connection that cannot service CDP attach requests — the
   *  extension bridge, for one — must not lose the ability to open tabs. The
   *  tools that set the state report their own failures, through
   *  _applyCdpNetworkStateToAllPages. A page that rejects the state is skipped
   *  until an explicit tool call gets it to accept one.
   *
   *  `force` sends the state even when it is now inert and retries a page that
   *  was skipped, which is how a reset clears a throttle that is still live in
   *  the browser. */
  private async _reapplyCdpNetworkState(
    page: playwright.Page,
    force = false
  ): Promise<boolean> {
    // Inert state is only safe to skip for a page that was never pushed anything,
    // which is what _appliedCdpState answers. A page that did accept a state the
    // session has since abandoned — a rolled-back cache toggle, a throttle that
    // failed on a sibling tab — still holds it and has to be corrected.
    const needsPush =
      force || this._hasCdpNetworkState() || this._appliedCdpState.has(page);
    if (!(this._isChromium() && needsPush)) {
      return true;
    }
    if (!force && this._cdpUnavailablePages.has(page)) {
      return false;
    }
    try {
      await this._applyCdpNetworkStateToPage(page);
      return true;
    } catch (error) {
      this._cdpUnavailablePages.add(page);
      logUnhandledError(error);
      return false;
    }
  }
  /** Lazily open (and cache) one CDP session per page. Only ever called for a
   *  Chromium browser, so a failure means the connection itself cannot serve a
   *  CDP session — the extension bridge does not forward Target.attachToTarget. */
  private _cdpSessionForPage(
    page: playwright.Page
  ): Promise<playwright.CDPSession> {
    let session = this._cdpSessions.get(page);
    if (!session) {
      session = page
        .context()
        .newCDPSession(page)
        .then(async (client) => {
          await client.send('Network.enable');
          return client;
        })
        .catch((error: unknown) => {
          // Don't keep a rejected promise cached — let the next call retry.
          this._cdpSessions.delete(page);
          throw new Error(
            'Cache/throttle control needs a CDP session, which this browser ' +
              'connection did not provide (connections through the --extension ' +
              'bridge cannot). ' +
              `Original error: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      this._cdpSessions.set(page, session);
    }
    return session;
  }
  /** Push the current cache + throttle state to one page over CDP, unless that
   *  page already holds it — CDP keeps the state per target across navigations,
   *  so re-sending it on every navigate/snapshot would be pure round-trip cost. */
  private async _applyCdpNetworkStateToPage(
    page: playwright.Page
  ): Promise<void> {
    // Read the state once, up front, and send exactly what was read. The fields
    // can change while the sends below are in flight — a sibling page's failure
    // rolling the state back, or a second tool call — and a record that did not
    // describe what the page received would make the next matching push look
    // like a duplicate and be skipped.
    const cacheDisabled = this._cacheDisabled;
    const conditions = this._networkConditions;
    const state = JSON.stringify({
      cacheDisabled,
      conditions: conditions ?? null,
    });
    if (this._appliedCdpState.get(page) === state) {
      return;
    }
    // Drop the record up front: if the pair of sends below fails halfway, the
    // page holds a state no entry describes, and the next push must not be
    // skipped as a duplicate.
    this._appliedCdpState.delete(page);
    const client = await this._cdpSessionForPage(page);
    await client.send('Network.setCacheDisabled', { cacheDisabled });
    // `offline` is a required field of emulateNetworkConditions, but offline mode
    // belongs to browser_network_state_set, which goes through Playwright's own
    // setOffline on its own CDP session. Chromium keeps these conditions per
    // session, so passing false here does not put an offline page back online —
    // 'the cache state can be changed while offline' in
    // tests/network-control.spec.ts pins that. Throttling is the exception,
    // because real conditions do supersede: see the test next to it. Negative
    // throughput and zero latency mean "no throttling".
    await client.send(
      'Network.emulateNetworkConditions',
      conditions
        ? { offline: false, ...conditions }
        : {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          }
    );
    this._appliedCdpState.set(page, state);
    this._cdpUnavailablePages.delete(page);
  }
  /** Push the state to every page on behalf of a tool that just set it, so a
   *  failure reaches the caller instead of being logged. Callers assert Chromium
   *  first, through _assertCdpNetworkControl. */
  private async _applyCdpNetworkStateToAllPages(): Promise<void> {
    const browserContext = await this.ensureBrowserContext();
    await Promise.all(
      browserContext
        .pages()
        .map((page) => this._applyCdpNetworkStateToPage(page))
    );
  }
  async startTracing(): Promise<void> {
    if (this.config.saveTrace) {
      throw new Error(
        'Cannot start interactive tracing while --save-trace is enabled; the session is already being traced.'
      );
    }
    if (this._interactiveTracing) {
      throw new Error('Tracing is already started');
    }
    const browserContext = await this.ensureBrowserContext();
    this._interactiveTracing = true;
    try {
      await browserContext.tracing.start({
        screenshots: true,
        snapshots: true,
      });
    } catch (error) {
      this._interactiveTracing = false;
      throw error;
    }
  }
  async stopTracing(path: string): Promise<void> {
    if (!this._interactiveTracing) {
      throw new Error('Tracing is not started');
    }
    const browserContext = await this.ensureBrowserContext();
    try {
      await browserContext.tracing.stop({ path });
    } finally {
      this._interactiveTracing = false;
    }
  }
  async closeTab(index: number | undefined): Promise<string> {
    const tab = index === undefined ? this._currentTab : this._tabs[index];
    if (!tab) {
      throw new Error(`Tab ${index} not found`);
    }
    const url = tab.page.url();
    await tab.page.close();
    return url;
  }
  outputFile(name: string): Promise<string> {
    return outputFile(this.config, this._clientInfo.rootPath, name);
  }
  private _onPageCreated(page: playwright.Page) {
    const newTab = new Tab(this, page, (closedTab) =>
      this._onPageClosed(closedTab)
    );
    this._tabs.push(newTab);
    this._currentTab ??= newTab;
    // Apply CDP network state (cache off / throttle) to pages that the browser
    // opens on its own, and to pages of a lazily-recreated context. Unawaited:
    // browser_navigate, browser_snapshot and browser_tab_list await the same work
    // through ensureTab, and the remaining tab tools act on a page that has been
    // around for at least one MCP round-trip.
    this._reapplyCdpNetworkState(page).catch(logUnhandledError);
  }
  private _onPageClosed(tab: Tab) {
    const index = this._tabs.indexOf(tab);
    if (index === -1) {
      return;
    }
    this._tabs.splice(index, 1);
    if (this._currentTab === tab) {
      this._currentTab = this._tabs[Math.min(index, this._tabs.length - 1)];
    }
    if (!this._tabs.length) {
      contextDebug('No tabs remaining, closing browser context');
      this.closeBrowserContext().catch((error) => {
        // Error is handled by logUnhandledError in closeBrowserContext
        contextDebug('Error closing browser context:', error);
      });
    }
  }
  async closeBrowserContext() {
    contextDebug('Closing browser context');
    this._closeBrowserContextPromise ??= this._closeBrowserContextImpl().catch(
      (error) => {
        contextDebug('Failed to close browser context:', error);
        logUnhandledError(error);
      }
    );
    await this._closeBrowserContextPromise;
    this._closeBrowserContextPromise = undefined;
    contextDebug('Browser context closed');
  }
  /** Drain the notices raised while getting hold of a browser. Read once: they
   *  describe a decision already made, so repeating them on every response
   *  would be noise. */
  takeNotices(): string[] {
    return this._pendingNotices.splice(0, this._pendingNotices.length);
  }
  isRunningTool() {
    return this._isRunningTool;
  }
  setRunningTool(isRunningTool: boolean) {
    this._isRunningTool = isRunningTool;
  }
  /**
   * Gets or creates the batch executor for this context
   */
  getBatchExecutor(): BatchExecutor {
    this._batchExecutor ??= (() => {
      // Create tool registry from available tools
      const toolRegistry = new Map();
      for (const tool of this.tools) {
        toolRegistry.set(tool.schema.name, tool);
      }
      return new BatchExecutor(this, toolRegistry);
    })();
    return this._batchExecutor;
  }
  private async _closeBrowserContextImpl() {
    if (!this._browserContextPromise) {
      return;
    }
    testDebug('close context');
    const promise = this._browserContextPromise;
    this._browserContextPromise = undefined;
    await promise.then(async ({ browserContext, close }) => {
      try {
        if (this.config.saveTrace) {
          await browserContext.tracing.stop();
        }
        if (this._interactiveTracing) {
          // Best-effort: discard the in-progress interactive trace when the
          // context is torn down (e.g. last tab closed) so state stays consistent.
          await browserContext.tracing.stop().catch(() => {
            // ignore
          });
          this._interactiveTracing = false;
        }
      } finally {
        // A trace that cannot be stopped (the browser is already gone, say) must
        // not leave the browser running and its profile claimed.
        await close();
      }
    });
  }
  async dispose() {
    this._abortController.abort('MCP context disposed');
    await this.closeBrowserContext();
    Context._allContexts.delete(this);
  }
  /** Put the Firefox no-cache headers on the context. They travel in
   *  contextOptions, which the factories that connect to an already-running
   *  browser drop, so assert them here too — with the configured extraHTTPHeaders
   *  included, since setExtraHTTPHeaders replaces the whole set rather than
   *  merging. A context handed to us through the library API belongs to the
   *  caller, who may have set headers we cannot see, so that one is left alone
   *  and reported as uncontrolled. */
  private async _applyCacheHeaderFallback(
    browserContext: playwright.BrowserContext
  ): Promise<void> {
    if (!this._cacheFallbackWillApply()) {
      return;
    }
    const headers = this.config.browser.contextOptions.extraHTTPHeaders;
    if (headers) {
      await browserContext.setExtraHTTPHeaders(headers);
      this._cacheHeadersApplied = true;
    }
  }
  private async _setupRequestInterception(
    context: playwright.BrowserContext,
    undo: Undo[]
  ) {
    // Each route is registered with the pattern and handler that unroute needs
    // to take it away again.
    const addRoute = async (
      pattern: string,
      handler: RouteEntry['handler']
    ) => {
      await context.route(pattern, handler);
      undo.push(() => context.unroute(pattern, handler));
    };
    const block = (route: playwright.Route) => route.abort('blockedbyclient');
    const allow = (route: playwright.Route) => route.continue();
    if (this.config.network?.allowedOrigins?.length) {
      await addRoute('**', block);
      await settleAll(
        this.config.network.allowedOrigins.map((origin) =>
          addRoute(`*://${origin}/**`, allow)
        )
      );
    }
    if (this.config.network?.blockedOrigins?.length) {
      await settleAll(
        this.config.network.blockedOrigins.map((origin) =>
          addRoute(`*://${origin}/**`, block)
        )
      );
    }
  }
  private _ensureBrowserContext() {
    this._browserContextPromise ??= (() => {
      contextDebug('Ensuring browser context exists');
      const promise = this._setupBrowserContext();
      promise.catch((error) => {
        contextDebug('Failed to setup browser context:', error);
        this._browserContextPromise = undefined;
      });
      return promise;
    })();
    return this._browserContextPromise;
  }
  private async _setupBrowserContext(): Promise<{
    browserContext: playwright.BrowserContext;
    close: () => Promise<void>;
  }> {
    if (this._closeBrowserContextPromise) {
      throw new Error('Another browser context is being closed.');
    }
    contextDebug('Setting up new browser context');
    const result = await this._browserContextFactory.createContext(
      { ...this._clientInfo, preferredUserDataDir: this._userDataDir },
      this._abortController.signal
    );
    const undo: Undo[] = [];
    try {
      await this._prepareBrowserContext(result, undo);
    } catch (error) {
      // The browser is already running and, for a persistent profile, its folder
      // is claimed; this handle is the only way to give both back. Dropping it
      // would leak a browser per failed call and make the retry find its own
      // profile "in use" and move to a numbered one. A context the caller
      // supplied is theirs: it may be shared or already in use, so a setup error
      // is not a reason to close it. It is given back as it was found instead,
      // without the routes and offline state that setup had added so far.
      if (this._browserContextFactory.name === CALLER_SUPPLIED_FACTORY) {
        await Promise.all(undo.map((step) => step().catch(logUnhandledError)));
      } else {
        await result.close().catch(logUnhandledError);
      }
      throw error;
    }
    return result;
  }
  /** Bring a freshly created browser context up to this session's state. The
   *  Context only records the new browser (profile, notice, tabs) once every step
   *  that can throw has run, so a failed attempt leaves nothing behind: the retry
   *  asks for the same profile as before and gets its notice again, rather than
   *  skipping a notice that was never delivered. */
  private async _prepareBrowserContext(
    {
      browserContext,
      notice,
      userDataDir,
    }: Awaited<ReturnType<BrowserContextFactory['createContext']>>,
    undo: Undo[]
  ): Promise<void> {
    // A caller-supplied context (createConnection's contextGetter) can be running
    // an engine the config knows nothing about; fall back to the configured name
    // for the contexts that report no browser.
    const browserName = browserContext.browser()?.browserType().name();
    await this._applyCacheHeaderFallback(browserContext);
    await this._setupRequestInterception(browserContext, undo);
    // Re-apply user routes and offline state so they survive a tab-close ->
    // lazy-recreate cycle (the browser context is rebuilt, but Context persists).
    await settleAll(
      this._routes.map(async (entry) => {
        await browserContext.route(entry.pattern, entry.handler);
        undo.push(() => browserContext.unroute(entry.pattern, entry.handler));
      })
    );
    if (this._offline) {
      await browserContext.setOffline(true);
      // A context's earlier offline state cannot be read, so the undo puts it
      // online, which is how one starts. A caller who hands over a context that
      // is already offline loses that if this setup fails.
      undo.push(() => browserContext.setOffline(false));
    }
    if (this.sessionLog) {
      // Not taken back if a later step fails: the recorder is switched on through
      // a private Playwright call, and there is no matching one to switch it off.
      await InputRecorder.create(this, browserContext);
    }
    if (this.config.saveTrace) {
      await browserContext.tracing.start({
        name: 'trace',
        screenshots: false,
        snapshots: true,
        sources: false,
      });
    }
    this._browserNameInUse = browserName;
    this._userDataDir = userDataDir;
    if (notice) {
      this._pendingNotices.push(notice);
    }
    for (const page of browserContext.pages()) {
      this._onPageCreated(page);
    }
    browserContext.on('page', (page) => this._onPageCreated(page));
  }
}
export class InputRecorder {
  private readonly _context: Context;
  private readonly _browserContext: playwright.BrowserContext;
  private constructor(
    context: Context,
    browserContext: playwright.BrowserContext
  ) {
    this._context = context;
    this._browserContext = browserContext;
  }
  static async create(
    context: Context,
    browserContext: playwright.BrowserContext
  ) {
    const recorder = new InputRecorder(context, browserContext);
    await recorder._initialize();
    return recorder;
  }
  private async _initialize() {
    const sessionLog = this._context.sessionLog;
    if (!sessionLog) {
      throw new Error('Session log is required for recorder initialization');
    }
    await (
      this._browserContext as unknown as {
        _enableRecorder: (config: unknown, handlers: unknown) => Promise<void>;
      }
    )._enableRecorder(
      {
        mode: 'recording',
        recorderMode: 'api',
      },
      {
        actionAdded: (
          page: playwright.Page,
          data: actions.ActionInContext,
          code: string
        ) => {
          if (this._context.isRunningTool()) {
            return;
          }
          const tab = Tab.forPage(page);
          if (tab) {
            sessionLog.logUserAction(data.action, tab, code, false);
          }
        },
        actionUpdated: (
          page: playwright.Page,
          data: actions.ActionInContext,
          code: string
        ) => {
          if (this._context.isRunningTool()) {
            return;
          }
          const tab = Tab.forPage(page);
          if (tab) {
            sessionLog.logUserAction(data.action, tab, code, true);
          }
        },
        signalAdded: (page: playwright.Page, data: actions.SignalInContext) => {
          if (this._context.isRunningTool()) {
            return;
          }
          if (data.signal.name !== 'navigation') {
            return;
          }
          const tab = Tab.forPage(page);
          const navigateAction: actions.Action = {
            name: 'navigate',
            url: data.signal.url,
            signals: [],
          };
          if (tab) {
            sessionLog.logUserAction(
              navigateAction,
              tab,
              `await page.goto('${data.signal.url}');`,
              false
            );
          }
        },
      }
    );
  }
}
