# Changelog

All notable changes to this fork — **[AndrewKirkovski/fast-playwright-mcp](https://github.com/AndrewKirkovski/fast-playwright-mcp)** — are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This fork descends from [`tontoko/fast-playwright-mcp`](https://github.com/tontoko/fast-playwright-mcp) `0.1.3`
(token optimization, batch execution, diagnostics, the unified selector system), which descends from
[`microsoft/playwright-mcp`](https://github.com/microsoft/playwright-mcp). Entries below cover what
**this** fork adds on top. See [`docs/UPSTREAM.md`](docs/UPSTREAM.md) for how we track upstream.

## [Unreleased]

### Added
- **`expectation.waitFor`: name what to wait for after an action.** One string: `text:Saved`,
  `textGone:Loading`, `element:#done` (any Playwright selector), `url:/done` or `dialog`. The wait
  runs after the signals and before the snapshot, with the limit of 15 seconds. If it does not hold,
  the answer gets one line and the action still counts as done. A bad name fails before the action.
  `browser_wait_for` accepts the same string in its `expectation`. A text or an element is found in
  any frame of the page, and `textGone` means gone from all frames.
- **`browser_wait_for` takes `diveInIframes`** (default off), so that `text` and `textGone` also look
  in child frames.
- **`browser_find_elements` can search inside frames.** The new `diveInIframes` option (same name as on the selector tools) adds every child `<iframe>`, up to 20, after the top document. The top document keeps priority on ties, each result from a frame names its frame in the reason, and the same selector in two frames gives two results. The result also tells you to pass `diveInIframes` to the tool that uses the selectors. Default is unchanged: only the top document is searched.
- **`--cdp-launch` — drive a Windows browser from a server running inside WSL.** Playwright always
  launches Chromium with `--remote-debugging-pipe` and drives it over inherited file descriptors,
  which do not survive the WSL → Windows interop boundary, so `--executable-path` pointed at
  `chrome.exe` from WSL starts a browser that immediately dies ("Remote debugging pipe file
  descriptors are not open"). `--cdp-launch` takes startup away from Playwright: the server spawns
  the browser itself with a TCP debugging port and connects over CDP. Supporting flags:
  `--cdp-launch-port` (default `9222`), `--cdp-launch-user-data-dir` (required; must be a dedicated
  profile, one per port, in the launched browser's own path format; a relative path or a folder
  directly in the root of a drive is refused, and for a `.exe` browser `/mnt/c/...` is read as
  `C:\...` while any other path without a drive letter or share is refused), and repeatable
  `--cdp-launch-arg`. Also configurable as `browser.cdpLaunch` and via `PLAYWRIGHT_MCP_CDP_LAUNCH*`.
  The browser starts lazily on first use, an existing one on the port is reused, and it outlives the
  server. Proxy, sandbox and `launchOptions.args` settings are translated into browser flags;
  `--user-data-dir` and non-Chromium browsers are rejected rather than silently ignored, and so are
  the settings that configure a browser context Playwright would create (`--storage-state`,
  `--user-agent`, `--viewport-size`, `--ignore-https-errors`, `--block-service-workers`, `--profile`,
  `contextOptions`), since this mode attaches to the context the browser already has. Options may be spread across the
  command line, an `env` block and a config file — they are combined first and validated once. A
  browser that starts but never becomes reachable is stopped rather than left running — by process
  group locally, and for a Windows binary launched from WSL by matching its dedicated profile
  directory Windows-side, since no signal crosses that boundary. Proxy settings are translated
  including the `<-loopback>` bypass Playwright adds, and proxy credentials, which have no command
  line equivalent, are rejected rather than silently dropped. Opt-in and inert by default: a Windows server still launches a Windows browser and a Linux server a Linux
  one through Playwright's own launcher.
- **iframe-piercing selectors** — opt-in `diveInIframes` (default off) on every selector-based tool
  (`browser_click`, `browser_type`, `browser_hover`, `browser_select_option`, `browser_drag`,
  element `browser_take_screenshot`, `browser_evaluate`, `browser_inspect_html`). When set, the
  `css`/`role`/`text` strategies search the main frame first, then fall back to child `<iframe>`s
  (incl. `about:srcdoc`). The action response notes the iframe path when a match is found in a frame.
- **`browser_emulate_media` tool** — emulate CSS media features via `page.emulateMedia()`
  (`colorScheme`, `contrast`, `forcedColors`, `media`, `reducedMotion`).
- **Per-workspace profile isolation** — the persistent browser profile is isolated per workspace with
  a lockfile pre-check, so concurrent sessions across projects don't collide on a shared profile.
- **`browser_find_elements` implicit ARIA roles** — role searches resolve implicit ARIA roles via
  `getByRole`, so a bare `<button>` matches `role: button` without an explicit `role` attribute.
- **New input / navigation tools** (ported from upstream): `browser_reload`; `browser_mouse_wheel`
  (wheel scroll by pixel delta; requires `--caps=vision`); and `browser_keydown` / `browser_keyup`
  (hold and release a key independently, enabling modifier combos like Shift-click).
- **Storage capability** (`--caps=storage`, opt-in) — 17 tools ported from upstream:
  - **Cookies**: `browser_cookie_list` / `_get` / `_set` / `_delete` / `_clear`.
  - **Web storage**: `browser_localstorage_*` and `browser_sessionstorage_*` (`list` / `get` / `set` /
    `delete` / `clear` each).
  - **Auth/session reuse**: `browser_storage_state` saves cookies + local storage to a JSON file and
    returns its path; `browser_set_storage_state` restores it (uses Playwright 1.61's
    `BrowserContext.setStorageState`).
- **`browser_fill_form`** (core) — fill multiple typed form fields (textbox/checkbox/radio/combobox/
  slider) in a single call, a token-efficient alternative to issuing separate type/select/check tools
  per field. Uses this fork's `selectors[]` targeting and supports `diveInIframes`.
- **Verify/assertion tools** (`--caps=testing`, opt-in) — `browser_verify_element_visible`,
  `browser_verify_text_visible`, `browser_verify_list_visible`, and `browser_verify_value`. Give an
  agent a definitive pass/fail signal (with a generated `expect(...)` snippet) without spending tokens
  on a snapshot to self-interpret.
- **Network routing / mocking** (`--caps=network`, opt-in) — `browser_route` (intercept a URL glob to
  fulfill a mock response or continue with header edits), `browser_route_list`, `browser_unroute`, and
  `browser_network_state_set` (toggle online/offline). Routes are tracked on the `Context` so they
  persist across navigations.
- **More ported tools**: `browser_press_sequentially` (page-level type, key-by-key) and
  `browser_console_clear` (core); `browser_generate_locator` (`--caps=testing`); `browser_get_config`
  (`--caps=config`, dumps the resolved config with credential fields redacted); and interactive
  tracing `browser_start_tracing` /
  `browser_stop_tracing` (`--caps=devtools`, saves a `.zip` trace; guarded against `--save-trace`).
  `browser_run_code` was intentionally **not** ported — it executes arbitrary Node code (not just
  page JS) and is a security escalation we chose not to enable by default.

### Fixed
- **An action no longer waits a fixed time.** After each action the server waited one second of
  quiet time, 1.5 seconds more after a page change and 2 seconds after each answer, and hoped that the
  page was ready. Ten clicks in a row took 10.4 s, where Playwright itself takes 0.3 to 0.5 s. The wait now ends on signals of the browser:
  no request that the page waits for is running (document, style sheet, script, `fetch` and XHR), a
  page change that started has loaded, and the page had one more render opportunity (two animation
  frames; one turn of the event loop when the page is hidden or draws no frames). That covers a
  request that the first answer starts and a page change after an answer, for example after a login.
  A `fetch` or XHR counts as answered when its headers arrive, since a page does not have to read the
  body and Chromium then never reports the end. Images, fonts, media, event streams, WebSockets and
  downloads no longer hold the wait. A page that closes or crashes, or a dialog that blocks it, ends
  the wait at once. The limit of 15 seconds stays as the last exit for a page that never gets quiet.
  When it is reached, the answer says so in one line and names what was still running, at most three
  addresses and without their query part.
- **An action waits for its element.** The server looked for an element once and failed if it was
  not there yet, and the fixed wait after the previous action hid this. A button that appeared 2.5 s
  after a click gave an error with the server and worked with Playwright. Now `browser_click`,
  `browser_type`, `browser_hover`, `browser_select_option`, `browser_drag`, `browser_fill_form`,
  `browser_evaluate` with selectors and element screenshots wait for the element with Playwright's
  own `locator.waitFor`, up to the action limit of 5 seconds
  (`TIMEOUTS.DEFAULT_PAGE_TIMEOUT`). It works with alternative selectors, with `diveInIframes` and
  with an iframe that appears or reloads later. An invalid selector, an ambiguous match and a `ref`
  fail at once. The reading tools (`browser_verify_*`, `browser_inspect_html`,
  `browser_find_elements`, the diagnose tools) do not wait: a missing element is an answer there.
- **The retries of the snapshot and the wait for a page change use signals.** A snapshot that fails
  because the page changed under it waits for the new document, not for 0.5 and 1 second. The wait for
  a page change in a snapshot waits for the load state of the page, and no longer polls every 100 ms
  or waits 5 seconds after a change inside the document (`pushState`). A navigation that ends in a
  download waits for the entry of the download, not for 0.5 seconds. The pause of 10 ms for each
  selector in the resolver is gone.
- **`--save-trace` no longer crashes the server.** Playwright 1.61's `startTraceViewerServer()` throws
  when called without options; the trace-viewer startup (which only prints a convenience URL) is now
  guarded so a viewer failure can't take down the server. The trace file is still saved via context
  tracing.
- **element-discovery CSS selector generation** is now robust to modern markup: per-class
  `CSS.escape()` for Tailwind-style names (`hover:text-primary`, `text-[13px]`, `w-1/2`), `classList`
  instead of `className` (handles SVG `SVGAnimatedString`), and `try/catch` guards around selector
  strategies.
- **`browser_network_requests` filters no longer return requests that were filtered out.** The
  filtered result was matched back to the recorded requests by URL and method only, so a filter for
  status 500 also returned the 200 of an earlier request to the same URL, and the summary counted
  both. It now matches by identity and keeps the same order.
- **A failed browser setup no longer leaks the browser.** When a step after the browser launched threw
  (cache headers, routes, session recording, tracing), the handle that closes it was dropped: the
  browser kept running, its profile stayed claimed, and each retry started another browser on the
  next numbered profile. Setup now closes the browser and rethrows the original error. A context
  supplied through `createConnection` is left open, as before.
- **`--cdp-launch` waits for a shared browser instead of failing.** Two servers on the same port and
  profile starting together both start Chrome, and the second one hands off to the first and exits
  before the first has opened its debugging port. The second server used to fail at once with
  "exited without opening a CDP endpoint"; it now waits up to 5 seconds for the port.

### Security
- Bumped `@modelcontextprotocol/sdk` `^1.16.0` → `^1.29.0` (resolved 1.29.0).
- Bumped `ws` `^8.18.1` → `^8.21.0`, clearing GHSA-58qx-3vcg-4xpx (uninitialized memory disclosure).

### Changed
- **A timer that the page sets by itself is not waited for.** The browser sends no signal for a timer,
  for example an `alert` after 100 ms. With the fixed wait, such an effect was often in the answer
  of the action, by luck. Now it shows in the next answer, or the caller names it with
  `expectation.waitFor` (`dialog`, `text:...`). The test `alert dialog w/ race` names the dialog, and
  a test shows that a dialog that is not named appears in the next answer.
- **Removed the constants `WAIT_FOR_COMPLETION`, `STABILITY_WAIT`, `NETWORK_IDLE_TIMEOUT` and
  `RETRY_DELAY`** of `TIMEOUTS`. Added `COMPLETION_LIMIT` (15 s) and `FRAME_SIGNAL_LIMIT` (1 s). The
  limits for the error case are all in `src/config/constants.ts`.
- **Rolled Playwright to `1.61.0-alpha-1781023400000`** (from `1.58.0-alpha-1766189059000`; tracks
  microsoft v0.0.76). 1.61 bundled playwright-core's internals and removed several internal methods
  this fork relied on. All internal reach-throughs are now centralized behind a typed declaration in
  `src/utils/playwright-internal.ts` (`asLocator`, `registry`, `registryDirectory`,
  `startTraceViewerServer` via `lib/coreBundle`), and snapshot / evaluate / code-gen moved onto public
  APIs: `page.ariaSnapshot({ mode: 'ai' })`, `page`/`locator.evaluate(fn, expr)`, and
  `locator.normalize()`. No behavioral changes to tools.

## [0.1.3] — baseline (inherited from tontoko/fast-playwright-mcp)

Token optimization (`expectation` parameter), image compression, `browser_batch_execute`, snapshot
control + diff detection, the diagnostic system (`browser_find_elements`, `browser_diagnose`),
`browser_inspect_html`, and the unified multi-strategy selector system. See the README for details.
