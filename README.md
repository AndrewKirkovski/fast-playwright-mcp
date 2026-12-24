## **Fast** Playwright MCP

This repository — **[AndrewKirkovski/fast-playwright-mcp](https://github.com/AndrewKirkovski/fast-playwright-mcp)** — is a fork of **[tontoko/fast-playwright-mcp](https://github.com/tontoko/fast-playwright-mcp)** (the token-optimized "Fast" Playwright MCP), which is itself a fork of **[microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp)**.

**Lineage:** `microsoft/playwright-mcp` → `tontoko/fast-playwright-mcp` (token optimization, batching, diagnostics, the unified selector system) → **this fork** (iframe-piercing selectors, media emulation, per-workspace profile isolation, implicit-role find — see [Additions in this fork](#additions-in-this-fork-andrewkirkovski)).

A Model Context Protocol (MCP) server that provides browser automation capabilities using [Playwright](https://playwright.dev). This server enables LLMs to interact with web pages through structured accessibility snapshots, bypassing the need for screenshots or visually-tuned models.

### Key Features

- **Fast and lightweight**. Uses Playwright's accessibility tree, not pixel-based input.
- **LLM-friendly**. No vision models needed, operates purely on structured data.
- **Deterministic tool application**. Avoids ambiguity common with screenshot-based approaches.

### Fast Server Features (from the `tontoko` upstream)

> The features in this section come from [`tontoko/fast-playwright-mcp`](https://github.com/tontoko/fast-playwright-mcp). For what **this** fork adds on top, see [Additions in this fork](#additions-in-this-fork-andrewkirkovski).

- **Token Optimization**. All tools support an `expectation` parameter to control response content:
  - `includeCode: false` - Suppress Playwright code generation to reduce tokens
  - `includeSnapshot: false` - Skip page snapshot for minimal responses (70-80% token reduction)
  - `includeConsole: false` - Exclude console messages
  - `includeTabs: false` - Hide tab information
- **Image Compression**. Screenshot tool supports `imageOptions`:
  - `format: 'jpeg'` - Use JPEG instead of PNG
  - `quality: 1-100` - Compress images (e.g., 50 for 50% quality)
  - `maxWidth: number` - Resize images to max width
- **Batch Execution**. Use `browser_batch_execute` for multiple operations:
  - Significant token reduction by eliminating redundant responses
  - Per-step and global expectation configuration
  - Error handling with `continueOnError` and `stopOnFirstError` options
- **Snapshot Control**. Limit snapshot size with `snapshotOptions`:
  - `selector: string` - Capture only specific page sections (recommended over maxLength)
  - `format: "aria"` - Accessibility tree format for LLM processing
- **Diff Detection**. Track only changes with `diffOptions`:
  - `enabled: true` - Show only what changed from previous state (massive token saver)
  - `format: "minimal"` - Ultra-compact diff output
  - Perfect for monitoring state changes during navigation or interactions
- **Diagnostic System**. Advanced debugging and element discovery tools:
  - `browser_find_elements` - Find elements using multiple search criteria (text, role, attributes)
  - `browser_diagnose` - Comprehensive page analysis with performance metrics and troubleshooting
  - Enhanced error handling with alternative element suggestions
  - Page structure analysis (iframes, modals, accessibility metrics)
  - Performance monitoring with execution time under 300ms
- **Enhanced Selector System**. Unified element selection with multiple strategies:
  - **Selector Arrays**: All element-based tools now support multiple selectors with automatic fallback
  - **4 Selector Types**: 
    - `ref`: System-generated element IDs from previous tool results (highest priority)
    - `role`: ARIA roles with optional text matching (e.g., `{role: "button", text: "Submit"}`)
    - `css`: Standard CSS selectors (e.g., `{css: "#submit-btn"}`)
    - `text`: Text content search with optional tag filtering (e.g., `{text: "Click me", tag: "button"}`)
  - **Intelligent Resolution**: Parallel CSS resolution, sequential role matching, automatic fallback
  - **Multiple Match Handling**: When multiple elements match, returns candidate list for LLM selection
  - **HTML Inspection**: New `browser_inspect_html` tool for intelligent content extraction with depth control

### Additions in this fork (AndrewKirkovski)

On top of [`tontoko/fast-playwright-mcp`](https://github.com/tontoko/fast-playwright-mcp), this fork adds:

- **iframe-piercing selectors** _(opt-in, default off)_. Every selector-based tool — `browser_click`, `browser_type`, `browser_hover`, `browser_select_option`, `browser_drag`, `browser_take_screenshot` (element shots), `browser_evaluate`, `browser_inspect_html` — takes an optional **`diveInIframes: true`** parameter. When set, the `css` / `role` / `text` strategies search the main frame first and, only if the top document has no match, fall back to every child `<iframe>` (including `about:srcdoc` hosts) — without it, any element inside an iframe is unreachable except via `browser_evaluate`. **Default is `false`** — top-document only, identical to upstream — so nothing changes unless you ask for it. (`ref` selectors resolve across frames via Playwright's native `aria-ref` regardless, and `browser_snapshot` already includes same-process iframe content. `browser_find_elements` is a separate discovery engine and remains top-document only.)
  - **Frame-path metadata**. When `diveInIframes` matches an element inside a frame, the action response adds a note with the **iframe path** — the chain from the top document down to the matched frame, each hop identified by its `<iframe>` `title` / `name` / `id` / URL (and `depth`). The resolution result carries this as a structured `frame: { depth, path: FrameStep[] }`.
  - **Labeling `srcdoc` frames** (app convention, not tool-specific). A `srcdoc` iframe's URL is just `about:srcdoc`, so to make the path readable, set a standard **`title`** (recommended — it's the frame's accessible description) and/or **`name`** attribute on the `<iframe>` describing what it loads (e.g. `<iframe title="my-app: /events/123/galleries" name="app-main" srcdoc="…">`). Any app that does this gets self-describing frame paths for free.
- **Waiting without a fixed time**. An action no longer pays a fixed wait (a quiet time of one second after each action, 1.5 seconds more after a page change, and 2 seconds after each answer). Waits end on signals of the browser, and each limit exists only for the error case.
  - **Elements**. An action waits for its element, as Playwright does, up to the action limit of 5 seconds (`TIMEOUTS.DEFAULT_PAGE_TIMEOUT` in `src/config/constants.ts`, the same value that Playwright uses for each action of the page). The wait is Playwright's own `locator.waitFor`. With several alternative selectors, the first one that matches wins, as before, and the wait ends when any of them appears. With `diveInIframes`, it also covers an iframe that appears or reloads later. An invalid selector, an ambiguous match and a `ref` fail at once, because waiting cannot change them. If the element does not come, the error says: `Waited 5 s for it, the limit for an element.`
  - **Which tools wait**. `browser_click`, `browser_type`, `browser_hover`, `browser_select_option`, `browser_drag`, `browser_fill_form`, `browser_evaluate` with selectors and element screenshots wait, because Playwright waits for the element of an action. The reading tools do not wait, so a missing element is an answer and not a delay: `browser_verify_*` (an assertion reports the page as it is now; use `browser_wait_for` before it when the element comes later), `browser_inspect_html`, `browser_find_elements` and the diagnose tools.
  - **End of an action**. The action is over when no request that the page waits for is running (document, style sheet, script, `fetch` and XHR), a page change that started has loaded, and the page had one more render opportunity (two animation frames, or one turn of its event loop when the page is hidden or draws no frames) in which it started nothing new. A `fetch` or XHR counts as answered when its headers arrive, because a page does not have to read the body and Chromium then never reports the end. Images, fonts, media, event streams, WebSockets and downloads do not hold the wait. A page that closes or crashes, and a dialog that blocks the page, end it at once.
  - **Limits**. If a wait does not end, it ends at its limit and the answer says so in one line, with what was still running (at most three addresses, without their query part). `TIMEOUTS.COMPLETION_LIMIT` (15 seconds, counted from the end of the action) is the limit for the wait after an action and for `expectation.waitFor`. `TIMEOUTS.LOAD_STATE_TIMEOUT` (5 seconds) is the limit for the load of a new page, the same as for `browser_navigate`, so an image that never comes does not hold the action longer. `TIMEOUTS.FRAME_SIGNAL_LIMIT` (1 second) is the limit for one render opportunity. A browser that never draws a frame (for example a headless engine without a compositor) pays it once for each page, then the page is marked and takes one turn of its event loop instead. All limits are in `src/config/constants.ts`.
  - **A timer of the page**. The browser sends no signal for a timer that the page sets itself, for example an `alert` after 100 ms. The action returns first, and the effect shows in the next answer. To have it in the answer of the action, name it with `expectation.waitFor`.
  - **`expectation.waitFor`**. One string that names what to wait for after the action: `text:Saved` (text is visible), `textGone:Loading` (text is not visible), `element:#done` (an element is visible, any Playwright selector), `url:/done` (the address contains the text) or `dialog` (a dialog opened). The wait runs after the signals, before the snapshot, and ends at `TIMEOUTS.COMPLETION_LIMIT`. If it does not hold by then, or if a dialog or a file chooser blocks the page first, the answer gets one line and the action still counts as done. A bad name fails before the action, for every tool and for a step of a batch. `browser_wait_for` accepts the same string in its `expectation`. The text and the element can be in any frame of the page.
- **`browser_emulate_media` tool**. Emulate CSS media features via Playwright's `page.emulateMedia()`: `colorScheme` (`light` / `dark` / `no-preference`), `contrast`, `forcedColors`, `media` (`screen` / `print`), and `reducedMotion`. Pass `null` for a field to disable its emulation. Handy for verifying dark mode and print styles.
- **Per-workspace profile isolation**. The persistent browser profile is isolated per workspace, with a lockfile pre-check, so concurrent sessions across different projects don't collide on a single shared profile (`profile in use` errors).
- **Concurrent agents in one workspace**. A second server no longer fails on the busy profile: it moves to the next free one and says so in its first response. `--profile <name>` pins a persistent profile per agent, and `--isolated` remains the simplest option when the profile does not need to survive. See [Running several agents at once](#running-several-agents-at-once).
- **`browser_find_elements` implicit ARIA roles**. Role searches resolve implicit ARIA roles via `getByRole`, so e.g. a bare `<button>` matches `role: button` without an explicit `role="button"` attribute.
- **HTTP cache off by default**. The page's own requests always hit the network, so a rebuilt page is not masked by stale cached assets. Opt back into caching with `--enable-cache` / `network.cacheEnabled`. See [HTTP cache](#http-cache) for the engine differences and what the default does not cover.

### Requirements
- Node.js 18 or newer
- VS Code, Cursor, Windsurf, Claude Desktop, Goose or any other MCP client

<!--
// Generate using:
node utils/generate-links.js
-->

### Getting started

First, install the Playwright MCP server with your client.

**Standard config** works in most of the tools:

```js
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "github:AndrewKirkovski/fast-playwright-mcp"
      ]
    }
  }
}
```

[<img src="https://img.shields.io/badge/VS_Code-VS_Code?style=flat-square&label=Install%20Server&color=0098FF" alt="Install in VS Code">](https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522fast-playwright%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522github%253AAndrewKirkovski%252Ffast-playwright-mcp%2522%255D%257D) [<img alt="Install in VS Code Insiders" src="https://img.shields.io/badge/VS_Code_Insiders-VS_Code_Insiders?style=flat-square&label=Install%20Server&color=24bfa5">](https://insiders.vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522fast-playwright%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522github%253AAndrewKirkovski%252Ffast-playwright-mcp%2522%255D%257D)


<details>
<summary>Claude Code</summary>

Use the Claude Code CLI to add the Playwright MCP server:

```bash
claude mcp add fast-playwright npx github:AndrewKirkovski/fast-playwright-mcp
```
</details>

<details>
<summary>Claude Desktop</summary>

Follow the MCP install [guide](https://modelcontextprotocol.io/quickstart/user), use the standard config above.

</details>

<details>
<summary>Cursor</summary>

#### Click the button to install:

[![Install MCP Server](https://cursor.com/deeplink/mcp-install-dark.svg)](cursor://anysphere.cursor-deeplink/mcp/install?name=fast-playwright&config=eyJjb21tYW5kIjoibnB4IGdpdGh1YjpBbmRyZXdLaXJrb3Zza2kvZmFzdC1wbGF5d3JpZ2h0LW1jcCJ9)

#### Or install manually:

Go to `Cursor Settings` -> `MCP` -> `Add new MCP Server`. Name to your liking, use `command` type with the command `npx github:AndrewKirkovski/fast-playwright-mcp`. You can also verify config or add command like arguments via clicking `Edit`.

</details>

<details>
<summary>Gemini CLI</summary>

Follow the MCP install [guide](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md#configure-the-mcp-server-in-settingsjson), use the standard config above.

</details>

<details>
<summary>Goose</summary>

#### Click the button to install:

[![Install in Goose](https://block.github.io/goose/img/extension-install-dark.svg)](https://block.github.io/goose/extension?cmd=npx&arg=github%3AAndrewKirkovski%2Ffast-playwright-mcp&id=fast-playwright&name=Fast%20Playwright&description=Interact%20with%20web%20pages%20through%20structured%20accessibility%20snapshots%20using%20Playwright)

#### Or install manually:

Go to `Advanced settings` -> `Extensions` -> `Add custom extension`. Name to your liking, use type `STDIO`, and set the `command` to `npx github:AndrewKirkovski/fast-playwright-mcp`. Click "Add Extension".
</details>

<details>
<summary>LM Studio</summary>

#### Click the button to install:

[![Add MCP Server playwright to LM Studio](https://files.lmstudio.ai/deeplink/mcp-install-light.svg)](https://lmstudio.ai/install-mcp?name=playwright&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyJnaXRodWI6QW5kcmV3S2lya292c2tpL2Zhc3QtcGxheXdyaWdodC1tY3AiXX0=)

#### Or install manually:

Go to `Program` in the right sidebar -> `Install` -> `Edit mcp.json`. Use the standard config above.
</details>

<details>
<summary>opencode</summary>

Follow the MCP Servers [documentation](https://opencode.ai/docs/mcp-servers/). For example in `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "playwright": {
      "type": "local",
      "command": [
        "npx",
        "github:AndrewKirkovski/fast-playwright-mcp"
      ],
      "enabled": true
    }
  }
}

```
</details>

<details>
<summary>Qodo Gen</summary>

Open [Qodo Gen](https://docs.qodo.ai/qodo-documentation/qodo-gen) chat panel in VSCode or IntelliJ → Connect more tools → + Add new MCP → Paste the standard config above.

Click <code>Save</code>.
</details>

<details>
<summary>VS Code</summary>

#### Click the button to install:

[<img src="https://img.shields.io/badge/VS_Code-VS_Code?style=flat-square&label=Install%20Server&color=0098FF" alt="Install in VS Code">](https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522fast-playwright%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522github%253AAndrewKirkovski%252Ffast-playwright-mcp%2522%255D%257D) [<img alt="Install in VS Code Insiders" src="https://img.shields.io/badge/VS_Code_Insiders-VS_Code_Insiders?style=flat-square&label=Install%20Server&color=24bfa5">](https://insiders.vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522fast-playwright%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522github%253AAndrewKirkovski%252Ffast-playwright-mcp%2522%255D%257D)

#### Or install manually:

Follow the MCP install [guide](https://code.visualstudio.com/docs/copilot/chat/mcp-servers#_add-an-mcp-server), use the standard config above. You can also install the Playwright MCP server using the VS Code CLI:

```bash
# For VS Code
code --add-mcp '{"name":"fast-playwright","command":"npx","args":["github:AndrewKirkovski/fast-playwright-mcp"]}'
```

After installation, the Playwright MCP server will be available for use with your GitHub Copilot agent in VS Code.
</details>

<details>
<summary>Windsurf</summary>

Follow Windsurf MCP [documentation](https://docs.windsurf.com/windsurf/cascade/mcp). Use the standard config above.

</details>

### Configuration

Playwright MCP server supports following arguments. They can be provided in the JSON configuration above, as a part of the `"args"` list:

<!--- Options generated by update-readme.js -->

```
> npx github:AndrewKirkovski/fast-playwright-mcp --help
  --allowed-origins <origins>        semicolon-separated list of origins to
                                     allow the browser to request. Default is to
                                     allow all.
  --blocked-origins <origins>        semicolon-separated list of origins to
                                     block the browser from requesting.
                                     Blocklist is evaluated before allowlist. If
                                     used without the allowlist, requests not
                                     matching the blocklist are still allowed.
  --block-service-workers            block service workers
  --browser <browser>                browser or chrome channel to use, possible
                                     values: chrome, firefox, webkit, msedge.
  --caps <caps>                      comma-separated list of additional
                                     capabilities to enable, possible values:
                                     vision, pdf, storage, testing, network,
                                     config, devtools.
  --cdp-endpoint <endpoint>          CDP endpoint to connect to.
  --cdp-launch                       launch the browser given by
                                     --executable-path with a CDP debugging port
                                     and connect over CDP, instead of letting
                                     Playwright own the browser process. Needed
                                     to drive a Windows browser from a server
                                     running inside WSL, where Playwright's pipe
                                     transport cannot cross the interop
                                     boundary. Requires --executable-path and
                                     --cdp-launch-user-data-dir.
  --cdp-launch-arg <arg>             extra flag to pass to the browser launched
                                     by --cdp-launch. Repeat for multiple flags.
  --cdp-launch-port <port>           port the browser launched by --cdp-launch
                                     opens its CDP endpoint on. Default is 9222.
                                     A browser already listening there is
                                     reused.
  --cdp-launch-user-data-dir <path>  dedicated profile directory for the browser
                                     launched by --cdp-launch, in a form that
                                     browser understands (a Windows path such as
                                     C:\Users\<you>\AppData\Local\fast-playwright-mcp\cdp-profile-9222
                                     when launching a Windows browser from WSL).
                                     Use one directory per port, below the root
                                     of a drive, and reuse it.
  --config <path>                    path to the configuration file.
  --device <device>                  device to emulate, for example: "iPhone 15"
  --enable-cache                     enable the browser HTTP cache. Disabled by
                                     default so a page's own requests always hit
                                     the network.
  --executable-path <path>           path to the browser executable.
  --headless                         run browser in headless mode, headed by
                                     default
  --host <host>                      host to bind server to. Default is
                                     localhost. Use 0.0.0.0 to bind to all
                                     interfaces.
  --ignore-https-errors              ignore https errors
  --isolated                         keep the browser profile in memory, do not
                                     save it to disk.
  --image-responses <mode>           whether to send image responses to the
                                     client. Can be "allow" or "omit", Defaults
                                     to "allow".
  --no-sandbox                       disable the sandbox for all process types
                                     that are normally sandboxed.
  --output-dir <path>                path to the directory for output files.
  --port <port>                      port to listen on for SSE transport.
  --profile <name>                   name of the persistent profile to use in
                                     this workspace. Give each concurrent agent
                                     its own name; without it, a server whose
                                     profile is in use falls back to the next
                                     free one.
  --proxy-bypass <bypass>            comma-separated domains to bypass proxy,
                                     for example ".com,chromium.org,.domain.com"
  --proxy-server <proxy>             specify proxy server, for example
                                     "http://myproxy:3128" or
                                     "socks5://myproxy:8080"
  --save-session                     Whether to save the Playwright MCP session
                                     into the output directory.
  --save-trace                       Whether to save the Playwright Trace of the
                                     session into the output directory.
  --storage-state <path>             path to the storage state file for isolated
                                     sessions.
  --user-agent <ua string>           specify user agent string
  --user-data-dir <path>             path to the user data directory. If not
                                     specified, a temporary directory will be
                                     created.
  --viewport-size <size>             specify browser viewport size in pixels,
                                     for example "1280, 720"
```

<!--- End of options generated section -->

### User profile

You can run Playwright MCP with persistent profile like a regular browser (default), in isolated contexts for testing sessions, or connect to your existing browser using the browser extension.

**Persistent profile**

All the logged in information will be stored in the persistent profile, you can delete it between sessions if you'd like to clear the offline state.

**This fork isolates the profile per workspace** — the directory name includes a hash of the client's root path (or the server's working directory when none is provided), so concurrent sessions in different projects don't collide on a single shared profile. Override the location with the `--user-data-dir` argument. The default is:

```bash
# Windows
%USERPROFILE%\AppData\Local\ms-playwright\mcp-{channel}-{workspace-hash}

# macOS
~/Library/Caches/ms-playwright/mcp-{channel}-{workspace-hash}

# Linux
~/.cache/ms-playwright/mcp-{channel}-{workspace-hash}
```

`--profile <name>` appends `-{name}.{hash}` (the hash keeps distinct names apart even when they clean to the same text), and a server that fell back because the profile was busy appends `--{n}` (see [Running several agents at once](#running-several-agents-at-once)). Those extra directories are created on demand and never removed, so clear them too if you are wiping profile state.

**Isolated**

In the isolated mode, each session is started in the isolated profile. Every time you ask MCP to close the browser,
the session is closed and all the storage state for this session is lost. You can provide initial storage state
to the browser via the config's `contextOptions` or via the `--storage-state` argument. Learn more about the storage
state [here](https://playwright.dev/docs/auth).

```js
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "github:AndrewKirkovski/fast-playwright-mcp",
        "--isolated",
        "--storage-state={path/to/storage.json}"
      ]
    }
  }
}
```

**Browser Extension**

The Playwright MCP Chrome Extension allows you to connect to existing browser tabs and leverage your logged-in sessions and browser state. See [extension/README.md](extension/README.md) for installation and setup instructions.

### Driving a Windows browser from WSL (`--cdp-launch`)

A server running inside WSL cannot launch a Windows browser the normal way. Playwright always starts Chromium with `--remote-debugging-pipe` and drives it over inherited file descriptors 3 and 4, and those descriptors do not survive the WSL → Windows interop boundary. Point `--executable-path` at `chrome.exe` from WSL and the process starts, then immediately dies with:

```
[ERROR:chrome_main_delegate.cc] Remote debugging pipe file descriptors are not open.
```

`--cdp-launch` takes browser startup away from Playwright: the server spawns the browser itself with a TCP debugging port — which does cross the boundary — and connects over CDP.

```js
{
  "mcpServers": {
    "playwright": {
      "command": "node",
      "args": [
        "/path/to/fast-playwright-mcp/cli.js",
        "--cdp-launch",
        "--executable-path", "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
        "--cdp-launch-user-data-dir", "C:\\Users\\you\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222"
      ]
    }
  }
}
```

This mode is entirely opt-in. Without the flag nothing changes: a Windows server keeps launching a Windows browser and a Linux server a Linux one, both through Playwright's own launcher.

**Requirements**

- **WSL mirrored networking**, so WSL can reach a port the Windows side is listening on. It is the default on recent Windows 11 builds; otherwise add `networkingMode=mirrored` under `[wsl2]` in `%USERPROFILE%\.wslconfig` and run `wsl --shutdown`. To check, start Chrome on Windows with `--remote-debugging-port=9222` and run `curl http://127.0.0.1:9222/json/version` from WSL.
- **A Chromium-family browser.** Firefox and WebKit do not speak CDP, and the flag is rejected for them.
- **A dedicated profile directory**, given in a form the launched browser understands — a Windows path such as `C:\Users\<you>\AppData\Local\fast-playwright-mcp\cdp-profile-9222` when launching a Windows browser from WSL. This is required rather than optional: launching Chrome against a profile that is already open makes the new invocation hand off to the running instance and exit, so the debugging port never opens. Your everyday Chrome profile cannot be used. Sign in once inside the dedicated profile and it keeps those logins like any other persistent profile.
  - **One directory per port.** Name it after the port, as above, and reuse it on every run instead of creating a new one: Chrome fills a profile folder with cache and settings, and nothing deletes it for you.
  - **Write the full path out.** It must be absolute. `%LOCALAPPDATA%` and `~` are not expanded, and a relative path is refused. A folder directly in the root of a drive, such as `C:\cdp-profile`, is refused too, because that is where stray profile folders pile up.
  - **A `.exe` browser needs a Windows path.** Give a drive letter or a share, for example `C:\Users\you\...`. A WSL path under `/mnt/<drive>/` is read as the folder it stands for, so `/mnt/c/Users/you/...` becomes `C:\Users\you\...`. Any other path that starts with `/` is refused, because Windows would read it against the current drive and put the profile in the root of it.

**Behaviour**

- The browser starts lazily, on the first tool call that needs it — not when the server starts — so no window appears just because your editor launched the MCP server.
- A browser already listening on the port is adopted as-is. That is what lets the browser survive a server restart, and lets several servers share one browser.
- The browser is left running when the server exits, for the same reason. Close it yourself when you are done with it.
- Like `--cdp-endpoint`, this attaches to the browser's existing context, so connected clients share tabs. Use one client per server, or add `--isolated` for a fresh context per session.
- **A browser already on the port is adopted whatever its profile.** The port, not the profile directory, is what identifies a browser here — so a second server pointed at the same port joins the first one's browser and silently ignores its own `--cdp-launch-user-data-dir`. Give each agent its own port as well as its own profile, and keep your everyday Chrome off the port if you run it with `--remote-debugging-port`.
- `--proxy-server`, `--proxy-bypass`, `--no-sandbox` and `launchOptions.args` are translated into browser flags and do reach the spawned browser. `channel` does not — the binary comes from `--executable-path`. Proxy *credentials* are rejected rather than dropped: Chrome has no command line for them and Playwright can only answer the `407` for a browser it launched itself. Anything else, pass with `--cdp-launch-arg`.
- A browser that starts but never becomes reachable is stopped rather than left running. Signals cannot do this across the WSL boundary — the Linux process is only a stub, and even `SIGKILL` leaves the Windows process tree running — so for a Windows binary the server matches the browser on the profile directory it gave it and stops it Windows-side via PowerShell. The match is on the whole argument, not a prefix, so a server using `C:\Users\you\agent-1` will not touch one using `C:\Users\you\agent-1-extra`. That is why the profile directory must be dedicated: it is the handle used to identify our own browser and nobody else's. If the cleanup cannot be confirmed, the error says so and names the directory.
- `--headless` is honoured, but only when you ask for it. The usual headless default is derived from the *local* `DISPLAY`, which says nothing about a browser running on the other side of a platform boundary, so it is not applied here — a WSL session without `DISPLAY` still gets a visible Windows browser.
- `--user-data-dir` is rejected: it configures Playwright's persistent profile, which this mode does not use. `--cdp-launch-user-data-dir` is the one that applies.
- Device emulation (`--device`) is not supported, matching `--cdp-endpoint`.
- Settings that configure a browser context Playwright creates are rejected too, because this mode attaches to the context the browser already has: `--storage-state`, `--user-agent`, `--viewport-size`, `--ignore-https-errors`, `--block-service-workers`, `--profile`, and the same settings in a config file's `contextOptions`. Without the check they would be ignored and the browser would start without them, for example logged out. `--isolated` still works. Sign in once inside the dedicated profile instead of using `--storage-state`.
- Options may be split across the command line, an `env` block and a config file; they are combined first and checked once, so putting the executable path in `env` and the flags in `args` works.

**Options**

| Flag | Environment variable | Meaning |
| --- | --- | --- |
| `--cdp-launch` | `PLAYWRIGHT_MCP_CDP_LAUNCH` | Enable the mode. |
| `--cdp-launch-port <port>` | `PLAYWRIGHT_MCP_CDP_LAUNCH_PORT` | Debugging port. Defaults to `9222`. A browser already listening there is reused. |
| `--cdp-launch-user-data-dir <path>` | `PLAYWRIGHT_MCP_CDP_LAUNCH_USER_DATA_DIR` | Dedicated profile directory, in the launched browser's path format. Required. Absolute, not in the root of a drive, one per port. |
| `--cdp-launch-arg <arg>` | — | Extra browser flag. Repeat for several. |

In a config file the `browser.cdpLaunch` block's presence is the switch — there is no flag to pass. Set `enabled: false` inside it to keep the settings without using them.

Running several agents against separate Windows browsers means giving each its own port *and* its own profile directory, since one profile cannot back two browsers:

```
--cdp-launch --cdp-launch-port 9222 --cdp-launch-user-data-dir C:\Users\<you>\AppData\Local\fast-playwright-mcp\cdp-profile-9222
--cdp-launch --cdp-launch-port 9223 --cdp-launch-user-data-dir C:\Users\<you>\AppData\Local\fast-playwright-mcp\cdp-profile-9223
```

Set `DEBUG=pw:mcp:cdp-launch` to see the spawn command line and the browser version the server connected to.

### Running several agents at once

A persistent profile can only be held by one browser at a time, and by default every server in a workspace derives the same one. That is fine for a single agent and gets in the way of several.

**Use `--isolated` for multi-agent work.** Each server gets a throwaway profile, so there is nothing to contend for. Nobody has to coordinate, and it is the cheapest option — you just start every run logged out.

```js
"args": ["github:AndrewKirkovski/fast-playwright-mcp", "--isolated"]
```

If the agents need a profile that survives — a login you do once and reuse — give each one its own name instead:

```js
"args": ["github:AndrewKirkovski/fast-playwright-mcp", "--profile", "agent-1"]
```

`--profile <name>` keeps a separate persistent profile per name within the workspace, so `agent-1` always comes back to its own cookies and logins.

Without either flag, a second server does not fail: it moves to the next free numbered profile and says so in its first tool response, along with what to pass to avoid the shuffle. The profile it lands on can differ between runs, so don't rely on it holding a particular login. A profile you named explicitly — through `--profile` or `--user-data-dir` — is never swapped out from under you; if it is already in use, that is an error, because silently handing you a different profile would lose the state you asked for.

Agents mostly do not share tabs: when the server launches the browser itself, each MCP client connection gets its own browser context even against one shared `--port` server, so "give each agent a tab" only applies within a single agent's session. What they do share there, with `--isolated`, is one browser process across all connected clients. The exceptions are the modes that attach to a browser the server does not exclusively own — `--cdp-endpoint` without `--isolated`, `--cdp-launch` without `--isolated`, and `--extension`. Those adopt the browser's existing context, so every connected client really is driving the same tabs, and the first one to close its last tab closes the browser for the others. Use one client per server in those modes.

Servers settle this between themselves before any browser starts, by claiming the directory — so it works the same on every engine, and two servers launched in the same instant still get different profiles. A browser *you* started outside the server is spotted separately, from the lock the engine itself keeps on a profile in use: Chromium's ProcessSingleton lock, Firefox's `parent.lock`. WebKit keeps no such lock, so a WebKit profile you are using yourself is not visible to the server — point it somewhere else with `--profile <name>` or `--user-data-dir`.

### HTTP cache

**The browser HTTP cache is disabled by default**, so the requests a page makes go to the network every time. A warm cache makes re-navigations serve stale assets, which hides rebuilds and makes the agent reason about an outdated page.

Turn caching back on for a whole session with `--enable-cache`, the `PLAYWRIGHT_MCP_CACHE_ENABLED=true` environment variable, or `network.cacheEnabled: true` in the config file. On Chromium with `--caps=network` enabled, `browser_cache_set` also toggles it at runtime and `browser_network_reset` restores the configured default.

On Chromium this uses CDP `Network.setCacheDisabled`, the mechanism behind the DevTools "Disable cache" checkbox, applied to the page's own CDP session. Firefox has no CDP equivalent, so it sends `Cache-Control: no-cache, no-store, max-age=0` and `Pragma: no-cache` on every request instead; headers you set in `contextOptions.extraHTTPHeaders` take precedence. **WebKit has no working equivalent** — it serves subresources from its own cache without consulting the network layer, so those headers change nothing there and are not sent; on WebKit this setting does nothing.

Caveats:

- The `--extension` bridge cannot open the CDP session the Chromium path needs, so the default does not apply to browsers driven through it.
- Pages the browser opens by itself (`window.open`, `target="_blank"`) are attached to shortly after they start loading, so anything they load before that lands can still come from cache.
- On Chromium the cache state rides on the page's own CDP session, so anything with a CDP target of its own does not get it — cross-origin iframes and web workers, for instance. Requests the page itself makes, including same-origin frames, are covered.
- On Firefox the fallback headers go out with every request, so the origin server sees them. If you are measuring CDN or cache behaviour there, start with `--enable-cache`.
- `--cdp-endpoint` without `--isolated` adopts the tabs the browser already has open, so the default applies to those too, for as long as the server stays attached.
- A browser context supplied through the library API (`createConnection`'s context getter) is left alone, because setting headers on it would replace ones the caller may have set. On Firefox the cache default therefore does not apply to it. Other connection modes that build a context without `contextOptions` — `browser.remoteEndpoint` — still get the fallback headers re-asserted, though every other context option is lost there.

### Configuration file

The Playwright MCP server can be configured using a JSON configuration file. You can specify the configuration file
using the `--config` command line option:

```bash
npx github:AndrewKirkovski/fast-playwright-mcp --config path/to/config.json
```

<details>
<summary>Configuration file schema</summary>

```typescript
{
  // Browser configuration
  browser?: {
    // Browser type to use (chromium, firefox, or webkit)
    browserName?: 'chromium' | 'firefox' | 'webkit';

    // Keep the browser profile in memory, do not save it to disk.
    isolated?: boolean;

    // Path to user data directory for browser profile persistence
    userDataDir?: string;

    // Name of the persistent profile to use within this workspace. Give each concurrent
    // agent its own name; without it, a server whose profile is in use falls back to the
    // next free one. Ignored when userDataDir is set.
    profile?: string;

    // Browser launch options (see Playwright docs)
    // @see https://playwright.dev/docs/api/class-browsertype#browser-type-launch
    launchOptions?: {
      channel?: string;        // Browser channel (e.g. 'chrome')
      headless?: boolean;      // Run in headless mode
      executablePath?: string; // Path to browser executable
      // ... other Playwright launch options
    };

    // Browser context options
    // @see https://playwright.dev/docs/api/class-browser#browser-new-context
    contextOptions?: {
      viewport?: { width: number, height: number };
      // ... other Playwright context options
    };

    // CDP endpoint for connecting to existing browser
    cdpEndpoint?: string;

    // Launch the browser binary directly with a CDP debugging port instead of
    // letting Playwright own the process. Needed to drive a Windows browser
    // from a server running inside WSL.
    // @see #driving-a-windows-browser-from-wsl---cdp-launch
    cdpLaunch?: {
      enabled?: boolean;      // Defaults to true when the block is present
      port?: number;          // Debugging port (default: 9222)
      userDataDir?: string;   // Dedicated profile dir, in the browser's path format
      args?: string[];        // Extra browser flags
      headless?: boolean;     // No default; unlike launchOptions.headless
    };

    // Remote Playwright server endpoint
    remoteEndpoint?: string;
  },

  // Server configuration
  server?: {
    port?: number;  // Port to listen on
    host?: string;  // Host to bind to (default: localhost)
  },

  // List of opt-in tool capabilities (core capabilities are always enabled)
  capabilities?: Array<
    | 'vision'   // Coordinate-based interactions
    | 'pdf'      // PDF generation
    | 'storage'  // Cookies & web storage
    | 'testing'  // Assertions & locator generation
    | 'network'  // Request routing & mocking
    | 'config'   // Config inspection
    | 'devtools' // Interactive tracing
  >;

  // Whether to save the Playwright MCP session into the output directory
  saveSession?: boolean;

  // Whether to save the Playwright trace of the session into the output directory
  saveTrace?: boolean;

  // Directory for output files
  outputDir?: string;

  // Network configuration
  network?: {
    // List of origins to allow the browser to request. Default is to allow all. Origins matching both `allowedOrigins` and `blockedOrigins` will be blocked.
    allowedOrigins?: string[];

    // List of origins to block the browser to request. Origins matching both `allowedOrigins` and `blockedOrigins` will be blocked.
    blockedOrigins?: string[];

    // Whether the browser HTTP cache is enabled. Defaults to false; see the HTTP cache section for the engine differences.
    cacheEnabled?: boolean;
  };
 
  /**
   * Whether to send image responses to the client. Can be "allow" or "omit". 
   * Defaults to "allow".
   */
  imageResponses?: 'allow' | 'omit';
}
```
</details>

### Standalone MCP server

When running headed browser on system w/o display or from worker processes of the IDEs,
run the MCP server from environment with the DISPLAY and pass the `--port` flag to enable HTTP transport.

```bash
npx github:AndrewKirkovski/fast-playwright-mcp --port 8931
```

And then in MCP client config, set the `url` to the HTTP endpoint:

```js
{
  "mcpServers": {
    "playwright": {
      "url": "http://localhost:8931/mcp"
    }
  }
}
```

<details>
<summary><b>Docker</b></summary>

**NOTE:** Docker only supports headless chromium. This fork does not publish a Docker image, so build it yourself from the included `Dockerfile`:

```
docker build -t fast-playwright-mcp .
```

Then reference the locally-built image in your MCP client config:

```js
{
  "mcpServers": {
    "playwright": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "--init", "fast-playwright-mcp"]
    }
  }
}
```
</details>

<details>
<summary><b>Programmatic usage</b></summary>

```js
import http from 'http';

import { createConnection } from '@andrewkirkovski/fast-playwright-mcp';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';

http.createServer(async (req, res) => {
  // ...

  // Creates a headless Playwright MCP server with SSE transport
  const connection = createConnection({ browser: { launchOptions: { headless: true } } });
  const transport = new SSEServerTransport('/messages', res);
  await connection.connect(transport);

  // ...
});
```
</details>

### Tools

<!--- Tools generated by update-readme.js -->

<details><summary><b>Core automation</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_batch_execute**
  - Title: Batch Execute Browser Actions
  - Description: Execute multiple browser actions in sequence. PREFER over individual tools for 2+ operations.
  - Parameters:
    - `steps` (array): Array of steps to execute in sequence. Recommended for form filling (multiple type→click), multi-step navigation, any workflow with 2+ known steps. Saves 90% tokens vs individual calls. Example: [{tool:"browser_navigate",arguments:{url:"https://example.com"}},{tool:"browser_type",arguments:{selectors:[{css:"#user"}],text:"john"}},{tool:"browser_click",arguments:{selectors:[{css:"#btn"}]}}]
    - `stopOnFirstError` (boolean, optional): Stop entire batch on first error
    - `globalExpectation` (optional): Default expectation for all steps. Recommended: {includeSnapshot:false,snapshotOptions:{selector:"#app"},diffOptions:{enabled:true}}. Per-step override with steps[].expectation
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_click**
  - Title: Perform click on web page
  - Description: Perform click on web page
  - Parameters:
    - `selectors` (array): Array of element selectors (max 5). Selectors are tried in order until one succeeds (fallback mechanism). Multiple matches trigger an error with candidate list. Supports: ref (highest priority), CSS (#id, .class, tag), role (button, textbox, etc.), text content. Example: [{css: "#submit"}, {role: "button", text: "Submit"}] - tries ID first, falls back to role+text
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `doubleClick` (boolean, optional): Double-click if true
    - `button` (string, optional): Mouse button (default: left)
    - `expectation` (object, optional): Page state capture config. Use batch_execute for multi-clicks
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_close**
  - Title: Close browser
  - Description: Close the page
  - Parameters: None
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_console_clear**
  - Title: Clear console messages
  - Description: Clear the collected console message buffer for the current tab
  - Parameters: None
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_console_messages**
  - Title: Get console messages
  - Description: Returns all console messages
  - Parameters:
    - `consoleOptions` (object, optional): undefined
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_diagnose**
  - Title: Diagnose page
  - Description: Analyze page complexity and performance characteristics. Reports on: iframe count, DOM size, modal states, element statistics. Use for: debugging slow pages, understanding page structure, or monitoring page complexity.
  - Parameters:
    - `searchForElements` (object, optional): Search for specific elements and include them in the report
    - `includePerformanceMetrics` (boolean, optional): Include performance metrics in the report
    - `includeAccessibilityInfo` (boolean, optional): Include accessibility information
    - `includeTroubleshootingSuggestions` (boolean, optional): Include troubleshooting suggestions
    - `diagnosticLevel` (string, optional): Level of diagnostic detail: none (no diagnostics), basic (critical only), standard (default), detailed (with metrics), full (all info)
    - `useParallelAnalysis` (boolean, optional): Use Phase 2 parallel analysis for improved performance and resource monitoring
    - `useUnifiedSystem` (boolean, optional): Use Phase 3 unified diagnostic system with enhanced error handling and monitoring
    - `configOverrides` (object, optional): Runtime configuration overrides for diagnostic system
    - `includeSystemStats` (boolean, optional): Include unified system statistics and health information
    - `expectation` (object, optional): undefined
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_drag**
  - Title: Drag mouse
  - Description: Perform drag and drop between two elements
  - Parameters:
    - `startSelectors` (array): Source element selectors for drag start
    - `endSelectors` (array): Target element selectors for drag end
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `expectation` (object, optional): Page state after drag. Use batch_execute for workflows
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_emulate_media**
  - Title: Emulate media features
  - Description: Emulate CSS media features (colorScheme, contrast, forcedColors, media, reducedMotion) via page.emulateMedia(). Pass null for a field to disable its emulation. Omit a field to leave it unchanged.
  - Parameters:
    - `colorScheme` (optional): prefers-color-scheme. Pass null to disable emulation and fall back to system.
    - `contrast` (optional): prefers-contrast. Pass null to disable emulation.
    - `forcedColors` (optional): forced-colors. Pass null to disable emulation.
    - `media` (optional): CSS media type. "screen" or "print". Pass null to disable emulation.
    - `reducedMotion` (optional): prefers-reduced-motion. Pass null to disable emulation.
    - `expectation` (object, optional): Page state after emulation change
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_evaluate**
  - Title: Evaluate JavaScript
  - Description: Evaluate JavaScript expression on page or element and return result
  - Parameters:
    - `function` (string): JS function: () => {...} or (element) => {...}
    - `selectors` (array, optional): Optional element selectors. If provided, function receives element as parameter
    - `diveInIframes` (boolean, optional): Only affects `selectors` resolution (matching css/role/text inside child <iframe>s). It has NO effect on a bare `() => {...}` function — that ALWAYS runs in the top document, so `document.querySelector(...)` won't see iframe contents. To target an iframe, either pass `selectors` with `diveInIframes: true` (the function then receives the matched element), or, for a same-origin iframe (including srcdoc), reach into it in your function, e.g. `() => { const d = document.querySelector('iframe')?.contentDocument ?? document; return d.querySelectorAll('.foo').length; }`.
    - `expectation` (object, optional): Page state config. false for data extraction, true for DOM changes
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_file_upload**
  - Title: Upload files
  - Description: Upload one or multiple files to file input
  - Parameters:
    - `paths` (array): Absolute paths to upload (array)
    - `expectation` (object, optional): Page state config. Use batch_execute for click→upload
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_fill_form**
  - Title: Fill form
  - Description: Fill multiple form fields in a single call. Token-efficient alternative to issuing separate type/select/check tools per field.
  - Parameters:
    - `fields` (array): Fields to fill, in order
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `expectation` (object, optional): Page state after filling
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_find_elements**
  - Title: Find elements
  - Description: Find elements on the page using multiple search criteria such as text, role, tag name, or attributes. Returns matching elements sorted by confidence.
  - Parameters:
    - `searchCriteria` (object): Search criteria for finding elements
    - `maxResults` (number, optional): Maximum number of results to return
    - `includeDiagnosticInfo` (boolean, optional): Include diagnostic information about the page
    - `useUnifiedSystem` (boolean, optional): Use unified diagnostic system for enhanced error handling
    - `enableEnhancedDiscovery` (boolean, optional): Enable enhanced element discovery with contextual suggestions
    - `performanceThreshold` (number, optional): Performance threshold in milliseconds for element discovery
    - `expectation` (object, optional): undefined
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_handle_dialog**
  - Title: Handle a dialog
  - Description: Handle a dialog (alert, confirm, prompt)
  - Parameters:
    - `accept` (boolean): Accept (true) or dismiss (false)
    - `promptText` (string, optional): Text for prompt dialogs
    - `expectation` (object, optional): Page state after dialog. Use batch_execute for workflows
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_hover**
  - Title: Hover mouse
  - Description: Hover over element on page
  - Parameters:
    - `selectors` (array): Array of element selectors (max 5). Selectors are tried in order until one succeeds (fallback mechanism). Multiple matches trigger an error with candidate list. Supports: ref (highest priority), CSS (#id, .class, tag), role (button, textbox, etc.), text content. Example: [{css: "#submit"}, {role: "button", text: "Submit"}] - tries ID first, falls back to role+text
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `expectation` (object, optional): Page state after hover. Use batch_execute for hover→click
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_inspect_html**
  - Title: HTML inspection
  - Description: Extract and analyze HTML content from web pages with intelligent filtering and size control. Optimized for LLM consumption with configurable depth, format options, and automatic truncation.
  - Parameters:
    - `selectors` (array): Array of element selectors to inspect
    - `depth` (number, optional): Maximum hierarchy depth to extract
    - `includeStyles` (boolean, optional): Include computed CSS styles
    - `maxSize` (number, optional): Maximum size in bytes (1KB-500KB)
    - `format` (string, optional): Output format
    - `includeAttributes` (boolean, optional): Include element attributes
    - `preserveWhitespace` (boolean, optional): Preserve whitespace in content
    - `excludeSelector` (string, optional): CSS selector to exclude elements
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `includeSuggestions` (boolean, optional): Include CSS selector suggestions in output
    - `includeChildren` (boolean, optional): Include child elements in extraction
    - `optimizeForLLM` (boolean, optional): Optimize extracted HTML for LLM consumption
    - `expectation` (object, optional): Page state config (minimal for HTML inspection)
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_keydown**
  - Title: Press a key down
  - Description: Press and hold a key down without releasing it. Pair with browser_keyup for modifier combos (e.g. hold Shift, then click).
  - Parameters:
    - `key` (string): Key to hold down, e.g. `Shift`, `Control`, `ArrowLeft`, or `a`
    - `expectation` (object, optional): Page state config
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_keyup**
  - Title: Release a key
  - Description: Release a key previously held down with browser_keydown
  - Parameters:
    - `key` (string): Key to release, e.g. `Shift`, `Control`, `ArrowLeft`, or `a`
    - `expectation` (object, optional): Page state config
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_navigate**
  - Title: Navigate to a URL
  - Description: Navigate to a URL
  - Parameters:
    - `url` (string): The URL to navigate to
    - `expectation` (object, optional): Page state after navigation
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_navigate_back**
  - Title: Go back to previous page
  - Description: Go back to previous page
  - Parameters:
    - `expectation` (object, optional): Page state after going back
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_navigate_forward**
  - Title: Go forward to next page
  - Description: Go forward to next page
  - Parameters:
    - `expectation` (object, optional): Page state after going forward
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_network_requests**
  - Title: List network requests
  - Description: Returns network requests since loading the page with optional filtering
  - Parameters:
    - `urlPatterns` (array, optional): URL patterns to filter (supports regex)
    - `excludeUrlPatterns` (array, optional): URL patterns to exclude (takes precedence)
    - `statusRanges` (array, optional): Status code ranges (e.g., [{min:200,max:299}])
    - `methods` (array, optional): HTTP methods to filter
    - `maxRequests` (number, optional): Max requests to return (default: 20)
    - `newestFirst` (boolean, optional): Order by timestamp (default: newest first)
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_press_key**
  - Title: Press a key
  - Description: Press a key on the keyboard
  - Parameters:
    - `key` (string): Key to press
    - `expectation` (object, optional): Page state config. Use batch_execute for multiple keys
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_press_sequentially**
  - Title: Type text key by key
  - Description: Type text one character at a time via the keyboard (page-level, no element target). Use browser_type to fill a specific field.
  - Parameters:
    - `text` (string): Text to type
    - `submit` (boolean, optional): Press Enter after typing if true
    - `expectation` (object, optional): Page state config
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_reload**
  - Title: Reload page
  - Description: Reload the current page
  - Parameters:
    - `expectation` (object, optional): Page state after reload
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_resize**
  - Title: Resize browser window
  - Description: Resize the browser window
  - Parameters:
    - `width` (number): Width of the browser window
    - `height` (number): Height of the browser window
    - `expectation` (object, optional): undefined
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_select_option**
  - Title: Select option
  - Description: Select option in dropdown
  - Parameters:
    - `selectors` (array): Array of element selectors (max 5). Selectors are tried in order until one succeeds (fallback mechanism). Multiple matches trigger an error with candidate list. Supports: ref (highest priority), CSS (#id, .class, tag), role (button, textbox, etc.), text content. Example: [{css: "#submit"}, {role: "button", text: "Submit"}] - tries ID first, falls back to role+text
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `values` (array): Values to select (array)
    - `expectation` (object, optional): Page state after selection. Use batch_execute for forms
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_snapshot**
  - Title: Page snapshot
  - Description: Capture accessibility snapshot of current page
  - Parameters:
    - `expectation` (object, optional): Page state config
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_take_screenshot**
  - Title: Take a screenshot
  - Description: Take a screenshot of current page and return image data
  - Parameters:
    - `type` (string, optional): Image format for the screenshot. Default is png.
    - `filename` (string, optional): File name to save the screenshot to. Defaults to `page-{timestamp}.{png|jpeg}` if not specified.
    - `selectors` (array, optional): Optional element selectors for element screenshots. If not provided, viewport screenshot will be taken.
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `fullPage` (boolean, optional): When true, takes a screenshot of the full scrollable page, instead of the currently visible viewport. Cannot be used with element screenshots.
    - `expectation` (object, optional): Additional page state config
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_type**
  - Title: Type text
  - Description: Type text into editable element
  - Parameters:
    - `selectors` (array): Array of element selectors (max 5) supporting ref, role, CSS, or text-based selection
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `text` (string): Text to type into the element
    - `submit` (boolean, optional): Press Enter after typing if true
    - `slowly` (boolean, optional): Type slowly for auto-complete if true
    - `expectation` (object, optional): Page state config. Use batch_execute for forms
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_wait_for**
  - Title: Wait for
  - Description: Wait for text to appear or disappear, a time to pass, or expectation.waitFor
  - Parameters:
    - `time` (number, optional): Wait time in seconds
    - `text` (string, optional): undefined
    - `textGone` (string, optional): undefined
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
    - `expectation` (object, optional): Page state after wait
  - Read-only: **true**

</details>

<details><summary><b>Tab management</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_tab_close**
  - Title: Close a tab
  - Description: Close a tab by index or close current tab
  - Parameters:
    - `index` (number, optional): Tab index to close (omit for current)
    - `expectation` (object, optional): Page state after close
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_tab_list**
  - Title: List tabs
  - Description: List browser tabs with titles and URLs
  - Parameters:
    - `expectation` (object, optional): Page state config
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_tab_new**
  - Title: Open a new tab
  - Description: Open a new tab
  - Parameters:
    - `url` (string, optional): URL for new tab (optional)
    - `expectation` (object, optional): Page state of new tab
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_tab_select**
  - Title: Select a tab
  - Description: Select a tab by index
  - Parameters:
    - `index` (number): The index of the tab to select
    - `expectation` (object, optional): Page state after tab switch
  - Read-only: **true**

</details>

<details><summary><b>Browser installation</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_install**
  - Title: Install the browser specified in the config
  - Description: Install the browser specified in the config. Call this if you get an error about the browser not being installed.
  - Parameters: None
  - Read-only: **false**

</details>

<details><summary><b>Coordinate-based (opt-in via --caps=vision)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_mouse_click_xy**
  - Title: Click
  - Description: Click at specific coordinates
  - Parameters:
    - `element` (string): undefined
    - `x` (number): X coordinate (requires --caps=vision)
    - `y` (number): Y coordinate (requires --caps=vision)
    - `expectation` (object, optional): Page state after click. Prefer element ref over coords
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_mouse_drag_xy**
  - Title: Drag mouse
  - Description: Drag from one coordinate to another
  - Parameters:
    - `element` (string): undefined
    - `startX` (number): Start X (requires --caps=vision)
    - `startY` (number): Start Y (requires --caps=vision)
    - `endX` (number): End X
    - `endY` (number): End Y
    - `expectation` (object, optional): Page state after drag. Prefer element refs over coords
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_mouse_move_xy**
  - Title: Move mouse
  - Description: Move mouse to specific coordinates.Requires --caps=vision.x,y:coordinates.expectation:{includeSnapshot:false} for simple move,true to see hover effects.PREFER element-based interactions over coordinates when possible.
  - Parameters:
    - `element` (string): undefined
    - `x` (number): X coordinate
    - `y` (number): Y coordinate
    - `expectation` (object, optional): undefined
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_mouse_wheel**
  - Title: Scroll wheel
  - Description: Scroll the page with the mouse wheel by a pixel delta. Requires --caps=vision.
  - Parameters:
    - `deltaX` (number, optional): Horizontal scroll in pixels (default 0)
    - `deltaY` (number): Vertical scroll in pixels; positive scrolls down
    - `expectation` (object, optional): undefined
  - Read-only: **true**

</details>

<details><summary><b>PDF generation (opt-in via --caps=pdf)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_pdf_save**
  - Title: Save as PDF
  - Description: Save page as PDF
  - Parameters:
    - `filename` (string, optional): File name to save the pdf to. Defaults to `page-{timestamp}.pdf` if not specified.
  - Read-only: **true**

</details>

<details><summary><b>Cookies &amp; web storage (opt-in via --caps=storage)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_cookie_clear**
  - Title: Clear cookies
  - Description: Clear all cookies
  - Parameters: None
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_cookie_delete**
  - Title: Delete cookie
  - Description: Delete a specific cookie by name
  - Parameters:
    - `name` (string): Cookie name to delete
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_cookie_get**
  - Title: Get cookie
  - Description: Get a specific cookie by name
  - Parameters:
    - `name` (string): Cookie name to get
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_cookie_list**
  - Title: List cookies
  - Description: List all cookies, optionally filtered by domain/path
  - Parameters:
    - `domain` (string, optional): Filter cookies by domain substring
    - `path` (string, optional): Filter cookies by path prefix
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_cookie_set**
  - Title: Set cookie
  - Description: Set a cookie with optional flags (domain, path, expires, httpOnly, secure, sameSite). Domain defaults to the current page host.
  - Parameters:
    - `name` (string): Cookie name
    - `value` (string): Cookie value
    - `domain` (string, optional): Cookie domain
    - `path` (string, optional): Cookie path
    - `expires` (number, optional): Expiration as a Unix timestamp (seconds)
    - `httpOnly` (boolean, optional): Whether the cookie is HTTP only
    - `secure` (boolean, optional): Whether the cookie is secure
    - `sameSite` (string, optional): SameSite attribute
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_localstorage_clear**
  - Title: Clear localStorage
  - Description: Clear all localStorage for the current origin
  - Parameters: None
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_localstorage_delete**
  - Title: Delete localStorage item
  - Description: Delete a localStorage item by key
  - Parameters:
    - `key` (string): Key to delete
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_localstorage_get**
  - Title: Get localStorage item
  - Description: Get a localStorage item by key
  - Parameters:
    - `key` (string): Key to get
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_localstorage_list**
  - Title: List localStorage
  - Description: List all localStorage key-value pairs for the current origin
  - Parameters: None
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_localstorage_set**
  - Title: Set localStorage item
  - Description: Set a localStorage item
  - Parameters:
    - `key` (string): Key to set
    - `value` (string): Value to set
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_sessionstorage_clear**
  - Title: Clear sessionStorage
  - Description: Clear all sessionStorage for the current origin
  - Parameters: None
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_sessionstorage_delete**
  - Title: Delete sessionStorage item
  - Description: Delete a sessionStorage item by key
  - Parameters:
    - `key` (string): Key to delete
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_sessionstorage_get**
  - Title: Get sessionStorage item
  - Description: Get a sessionStorage item by key
  - Parameters:
    - `key` (string): Key to get
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_sessionstorage_list**
  - Title: List sessionStorage
  - Description: List all sessionStorage key-value pairs for the current origin
  - Parameters: None
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_sessionstorage_set**
  - Title: Set sessionStorage item
  - Description: Set a sessionStorage item
  - Parameters:
    - `key` (string): Key to set
    - `value` (string): Value to set
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_set_storage_state**
  - Title: Restore storage state
  - Description: Restore storage state (cookies + local storage) from a JSON file. Relative paths resolve against the output directory.
  - Parameters:
    - `filename` (string): Path to the storage state file to restore
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_storage_state**
  - Title: Save storage state
  - Description: Save storage state (cookies + local storage) to a JSON file in the output directory for later reuse with browser_set_storage_state
  - Parameters:
    - `filename` (string, optional): Output filename. Defaults to storage-state-<timestamp>.json
  - Read-only: **true**

</details>

<details><summary><b>Assertions &amp; locator generation (opt-in via --caps=testing)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_generate_locator**
  - Title: Generate locator
  - Description: Resolve the given selectors and return the Playwright locator string, for building test code
  - Parameters:
    - `selectors` (array): Element selectors (ref, role, css, or text), tried in order
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_verify_element_visible**
  - Title: Verify element visible
  - Description: Assert that an element is visible on the page
  - Parameters:
    - `selectors` (array): Element selectors (ref, role, css, or text), tried in order
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_verify_list_visible**
  - Title: Verify list visible
  - Description: Assert that a list element (resolved by selectors) contains all of the given item texts
  - Parameters:
    - `selectors` (array): Element selectors (ref, role, css, or text), tried in order
    - `items` (array): Item texts that must all be present in the list
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_verify_text_visible**
  - Title: Verify text visible
  - Description: Assert that text is visible on the page. Prefer browser_verify_element_visible when you know the element role.
  - Parameters:
    - `text` (string): Text to verify is visible on the page
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_verify_value**
  - Title: Verify value
  - Description: Assert a form element's current value or checked state
  - Parameters:
    - `selectors` (array): Element selectors (ref, role, css, or text), tried in order
    - `type` (string): Element type
    - `value` (string): Expected value. For checkbox/radio use "true"/"false".
    - `diveInIframes` (boolean, optional): When true, css/role/text selectors also search inside child <iframe>s (including srcdoc), main frame first. Default false: only the top document is searched.
  - Read-only: **true**

</details>

<details><summary><b>Request routing &amp; mocking (opt-in via --caps=network)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_cache_set**
  - Title: Toggle HTTP cache
  - Description: Enable or disable the browser HTTP cache, like DevTools "Disable cache". The cache is off unless the server was started with --enable-cache or network.cacheEnabled, so pass enabled: true to opt into caching until you toggle it back or reset. Chromium-only (Chrome/Edge) — uses CDP; not registered on Firefox/WebKit. Applies to all tabs and persists across navigations and new tabs. Safe to combine with browser_network_state_set offline unless a throttle is also active, since throttling owns the same CDP network emulation. Use browser_network_reset to go back to the session default.
  - Parameters:
    - `enabled` (boolean): true: normal caching. false: disable the cache so every request hits the network.
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_network_reset**
  - Title: Reset network customizations
  - Description: Clear all network customizations in one call: remove every route, go back online, and on Chromium restore the configured HTTP cache default (disabled unless --enable-cache) and clear throttling. Useful because routes, cache, throttle and offline otherwise persist across navigations.
  - Parameters: None
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_network_state_set**
  - Title: Set network state
  - Description: Toggle the browser between online and offline
  - Parameters:
    - `state` (string): Network state to apply
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_route**
  - Title: Mock network requests
  - Description: Intercept requests matching a URL pattern. Modes (first match wins): (1) abort=true fails the request (simulate a network error); (2) modifyResponse=true fetches the real response, then overlays any status/body/contentType/responseHeaders you supply; (3) any of status/body/contentType/responseHeaders set returns a pure mock; (4) otherwise the request continues with request-header edits.
  - Parameters:
    - `pattern` (string): URL glob to match (e.g. "**/api/users", "**/*.{png,jpg}")
    - `abort` (boolean, optional): Fail the request instead of responding (network error)
    - `abortErrorCode` (string, optional): Failure reason (requires abort=true; default "failed")
    - `modifyResponse` (boolean, optional): Fetch the real response first, then overlay the fields below. Uses a server-side fetch, so it is not subject to throttle/offline, and it still honors --allowed-origins/--blocked-origins.
    - `status` (number, optional): HTTP status to return (default 200 for a pure mock)
    - `body` (string, optional): Response body (text or JSON string)
    - `contentType` (string, optional): Content-Type header (e.g. "application/json")
    - `responseHeaders` (array, optional): Response headers to set, each "Name: Value"
    - `headers` (array, optional): Request headers to add, each "Name: Value"
    - `removeHeaders` (string, optional): Comma-separated request header names to remove
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_route_list**
  - Title: List network routes
  - Description: List all active network routes registered via browser_route
  - Parameters: None
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_throttle**
  - Title: Throttle network
  - Description: Emulate slow/limited network via CDP (bandwidth + latency). Chromium-only (Chrome/Edge); not registered on Firefox/WebKit. Pass a preset (use "none" to clear) OR custom downloadKbps/uploadKbps/latencyMs. Applies to all tabs and persists across navigations and new tabs. Do not combine with browser_network_state_set offline: throttling owns the same CDP network emulation, so the next navigation puts the page back online. Clear the throttle first, or use browser_network_reset.
  - Parameters:
    - `preset` (string, optional): Profile: "none" clears throttling; otherwise an approximate mobile profile. Ignores custom fields when set.
    - `downloadKbps` (number, optional): Custom download cap in kilobits/sec (omit for unlimited)
    - `uploadKbps` (number, optional): Custom upload cap in kilobits/sec (omit for unlimited)
    - `latencyMs` (number, optional): Custom added latency in milliseconds
  - Read-only: **false**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_unroute**
  - Title: Remove network routes
  - Description: Remove network routes matching a pattern, or all routes if no pattern is given
  - Parameters:
    - `pattern` (string, optional): URL pattern to remove (omit to remove all routes)
  - Read-only: **false**

</details>

<details><summary><b>Config inspection (opt-in via --caps=config)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_get_config**
  - Title: Get config
  - Description: Get the resolved MCP config (with credential fields redacted) after merging CLI options, environment variables and config file
  - Parameters: None
  - Read-only: **true**

</details>

<details><summary><b>Interactive tracing (opt-in via --caps=devtools)</b></summary>

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_start_tracing**
  - Title: Start tracing
  - Description: Start recording a Playwright trace (screenshots + DOM snapshots). Conflicts with --save-trace.
  - Parameters: None
  - Read-only: **true**

<!-- NOTE: This has been generated via update-readme.js -->

- **browser_stop_tracing**
  - Title: Stop tracing
  - Description: Stop trace recording and save it to a zip file in the output directory
  - Parameters:
    - `filename` (string, optional): Output filename. Defaults to trace-<timestamp>.zip
  - Read-only: **true**

</details>


<!--- End of tools generated section -->

## Token Optimization Features

Playwright MCP server includes advanced token optimization features to reduce token usage and improve performance through response filtering and batch execution.

### Response Filtering with Expectation Parameter

All browser tools support an optional `expectation` parameter that controls what information is included in the response. This can significantly reduce token usage by excluding unnecessary data.

#### Basic Usage

```json
// Standard call - includes all information (snapshot, console, tabs, etc.)
{
  "name": "browser_navigate",
  "arguments": {
    "url": "https://example.com"
  }
}

// Optimized call - only includes essential information
{
  "name": "browser_navigate",
  "arguments": {
    "url": "https://example.com",
    "expectation": {
      "includeSnapshot": false,
      "includeConsole": false,
      "includeTabs": false
    }
  }
}
```

#### Expectation Options

- **`includeSnapshot`** (boolean, default: varies by tool): Include page accessibility snapshot
- **`includeConsole`** (boolean, default: varies by tool): Include browser console messages
- **`includeDownloads`** (boolean, default: true): Include download information
- **`includeTabs`** (boolean, default: varies by tool): Include tab information
- **`includeCode`** (boolean, default: true): Include executed code in response
- **`waitFor`** (string, optional): Wait after the action for `text:X`, `textGone:X`, `element:SELECTOR`, `url:PART` or `dialog`. See [Additions in this fork](#additions-in-this-fork-andrewkirkovski).

#### Advanced Snapshot Options

```json
{
  "name": "browser_click",
  "arguments": {
    "element": "Login button",
    "ref": "#login-btn",
    "expectation": {
      "includeSnapshot": true,
      "snapshotOptions": {
        "selector": ".dashboard",
        "maxLength": 1000,
        "format": "text"
      }
    }
  }
}
```

#### Console Filtering Options

```json
{
  "name": "browser_navigate",
  "arguments": {
    "url": "https://example.com",
    "expectation": {
      "includeConsole": true,
      "consoleOptions": {
        "levels": ["error", "warn"],
        "maxMessages": 5,
        "patterns": ["^Error:"],
        "removeDuplicates": true
      }
    }
  }
}
```

### Batch Execution

Execute multiple browser actions in a single request with optimized response handling and flexible error control.

#### Basic Batch Execution

```json
{
  "name": "browser_batch_execute",
  "arguments": {
    "steps": [
      {
        "tool": "browser_navigate",
        "arguments": { "url": "https://example.com/login" }
      },
      {
        "tool": "browser_type",
        "arguments": { 
          "element": "username field", 
          "ref": "#username", 
          "text": "testuser" 
        }
      },
      {
        "tool": "browser_type",
        "arguments": { 
          "element": "password field", 
          "ref": "#password", 
          "text": "password" 
        }
      },
      {
        "tool": "browser_click",
        "arguments": { "element": "login button", "ref": "#login-btn" }
      }
    ]
  }
}
```

#### Advanced Batch Configuration

```json
{
  "name": "browser_batch_execute",
  "arguments": {
    "steps": [
      {
        "tool": "browser_navigate",
        "arguments": { "url": "https://example.com" },
        "expectation": { "includeSnapshot": false },
        "continueOnError": true
      },
      {
        "tool": "browser_click",
        "arguments": { "element": "button", "ref": "#submit" },
        "expectation": { 
          "includeSnapshot": true,
          "snapshotOptions": { "selector": ".result-area" }
        }
      }
    ],
    "stopOnFirstError": false,
    "globalExpectation": {
      "includeConsole": false,
      "includeTabs": false
    }
  }
}
```

#### Error Handling Options

- **`continueOnError`** (per step): Continue batch execution even if this step fails
- **`stopOnFirstError`** (global): Stop entire batch on first error
- Flexible combination allows for robust automation workflows

### Tool-Specific Defaults

Each tool has optimized defaults based on typical usage patterns:

- **Navigation tools** (`browser_navigate`): Include full context for verification
- **Interactive tools** (`browser_click`, `browser_type`): Include snapshot but minimal logging
- **Screenshot/snapshot tools**: Exclude additional context
- **Code evaluation**: Include console output but minimal other info
- **Wait operations**: Minimal output for efficiency

### Performance Benefits

- **Token Reduction**: 50-80% reduction in token usage with optimized expectations
- **Faster Execution**: 2-5x speed improvement with batch execution
- **Reduced Latency**: Fewer round trips between client and server
- **Cost Optimization**: Lower API costs due to reduced token consumption

### Response Diff Detection

The Fast Server includes automatic diff detection to efficiently track changes between consecutive tool executions:

```json
{
  "name": "browser_click",
  "arguments": {
    "element": "Load more button",
    "ref": "#load-more",
    "expectation": {
      "includeSnapshot": true,
      "diffOptions": {
        "enabled": true,
        "threshold": 0.1,
        "format": "unified",
        "maxDiffLines": 50,
        "context": 3
      }
    }
  }
}
```

#### Diff Detection Benefits

- **Minimal token usage**: Only changed content is shown instead of full snapshots
- **Change tracking**: Automatically detects what changed after actions
- **Flexible formats**: Choose between unified, split, or minimal diff formats
- **Smart caching**: Compares against previous response from the same tool

#### When to Use Diff Detection

1. **UI interactions without navigation**: Clicks, typing, hover effects
2. **Dynamic content updates**: Loading more items, real-time updates
3. **Form interactions**: Track changes as users fill forms
4. **Selective monitoring**: Use with CSS selectors to track specific areas

```json
{
  "name": "browser_type",
  "arguments": {
    "element": "Search input",
    "ref": "#search",
    "text": "playwright",
    "expectation": {
      "includeSnapshot": true,
      "snapshotOptions": {
        "selector": "#search-results"
      },
      "diffOptions": {
        "enabled": true,
        "format": "minimal"
      }
    }
  }
}
```

### Best Practices

1. **Use batch execution** for multi-step workflows
2. **Enable diff detection** for actions without page navigation
3. **Disable snapshots** for intermediate steps that don't need verification
4. **Use selective snapshots** with CSS selectors for large pages
5. **Filter console messages** to relevant levels only
6. **Combine global and step-specific expectations** for fine-grained control
7. **Use minimal diff format** for maximum token savings

### Diagnostic System Examples

**Find alternative elements when selectors fail:**
```json
{
  "name": "browser_find_elements",
  "arguments": {
    "searchCriteria": {
      "text": "Submit",
      "role": "button"
    },
    "maxResults": 5
  }
}
```

**Generate comprehensive page diagnostics:**
```json
{
  "name": "browser_diagnose",
  "arguments": {
    "includePerformanceMetrics": true,
    "includeAccessibilityInfo": true,
    "includeTroubleshootingSuggestions": true
  }
}
```

**Debug automation failures with enhanced errors:**
All tools automatically provide enhanced error messages with:
- Alternative element suggestions
- Page structure analysis
- Context-aware troubleshooting tips
- Performance insights

### Network Request Filtering

The `browser_network_requests` tool provides advanced filtering capabilities to reduce token usage by up to 80-95% when working with network logs.

#### Basic Usage Examples

```json
// Filter API requests only
{
  "name": "browser_network_requests",
  "arguments": {
    "urlPatterns": ["api/", "/graphql"]
  }
}

// Exclude analytics and tracking
{
  "name": "browser_network_requests", 
  "arguments": {
    "excludeUrlPatterns": ["analytics", "tracking", "ads"]
  }
}

// Success responses only
{
  "name": "browser_network_requests",
  "arguments": {
    "statusRanges": [{ "min": 200, "max": 299 }]
  }
}

// Recent errors only
{
  "name": "browser_network_requests",
  "arguments": {
    "statusRanges": [{ "min": 400, "max": 599 }],
    "maxRequests": 5,
    "newestFirst": true
  }
}
```

#### Advanced Filtering

```json
// Complex filtering for API debugging
{
  "name": "browser_network_requests",
  "arguments": {
    "urlPatterns": ["/api/users", "/api/posts"],
    "excludeUrlPatterns": ["/api/health"],
    "methods": ["GET", "POST"],
    "statusRanges": [
      { "min": 200, "max": 299 },
      { "min": 400, "max": 499 }
    ],
    "maxRequests": 10,
    "newestFirst": true
  }
}

// Monitor only failed requests
{
  "name": "browser_network_requests", 
  "arguments": {
    "statusRanges": [
      { "min": 400, "max": 499 },
      { "min": 500, "max": 599 }
    ],
    "maxRequests": 3
  }
}
```

#### Regex Pattern Support

```json
{
  "name": "browser_network_requests",
  "arguments": {
    "urlPatterns": ["^/api/v[0-9]+/users$"],
    "excludeUrlPatterns": ["\\.(css|js|png)$"]
  }
}
```

#### Token Optimization Benefits

- **Massive reduction**: 80-95% fewer tokens for large applications
- **Focused debugging**: See only relevant network activity
- **Performance monitoring**: Track specific endpoints or error patterns
- **Cost savings**: Lower API costs due to reduced token usage

#### When to Use Network Filtering

1. **API debugging**: Focus on specific endpoints and methods
2. **Error monitoring**: Track only failed requests
3. **Performance analysis**: Monitor slow or problematic endpoints  
4. **Large applications**: Reduce overwhelming network logs
5. **Token management**: Stay within LLM context limits

### Migration Guide

Existing code continues to work without changes. To optimize:

1. Start by adding `expectation: { includeSnapshot: false }` to intermediate steps
2. Use batch execution for sequences of 3+ operations
3. Gradually fine-tune expectations based on your specific needs
4. Use diagnostic tools when automation fails or needs debugging
