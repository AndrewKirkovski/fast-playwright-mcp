/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { cdpLaunchDebug } from './utils/log.js';

/**
 * Starting a browser ourselves and talking CDP over a TCP port, instead of
 * letting Playwright own the process.
 *
 * Playwright always launches Chromium with `--remote-debugging-pipe` and drives
 * it over inherited file descriptors 3 and 4. Those descriptors do not survive
 * the WSL -> Windows interop boundary, so a server running inside WSL cannot
 * launch `chrome.exe`: the process starts and immediately exits with
 * "Remote debugging pipe file descriptors are not open." A TCP debugging port
 * does cross that boundary, which is what this module sets up.
 *
 * This is strictly opt-in (`--cdp-launch`). Same-platform setups keep using
 * Playwright's own launcher.
 */
export type CdpLaunchConfig = {
  /** Browser binary to spawn. On WSL this is a `/mnt/c/...` path to a `.exe`. */
  executablePath: string;
  /** TCP port the browser opens its DevTools endpoint on. */
  port: number;
  /**
   * Profile directory, in a form the *browser* understands — a Windows path
   * when spawning a Windows binary from WSL. A dedicated directory is required:
   * pointing at a profile that is already open makes the new invocation hand
   * off to the running instance and never open the debugging port.
   */
  userDataDir: string;
  /** Run the spawned browser headless. */
  headless?: boolean;
  /** Extra flags appended to the browser command line verbatim. */
  args?: string[];
  /** How long to wait for the browser to answer. Defaults to 30s. */
  startupTimeoutMs?: number;
};

const PROBE_TIMEOUT_MS = 1000;
const POLL_INTERVAL_MS = 250;
const STARTUP_TIMEOUT_MS = 30_000;
/** Grace for a browser that holds the port but is not serving CDP yet. */
const REUSE_PROBE_TIMEOUT_MS = 5000;
/**
 * How long to keep polling once the browser process we started has exited and
 * the port is still shut. Starting against a profile that is already in use
 * hands off to the browser holding it and exits within moments, and that
 * browser may be one another server started a second ago that has not opened
 * its port yet. Exported for the test that checks the wait.
 */
export const HANDOFF_GRACE_MS = 5000;
/** Budget for the Windows-side cleanup, which shells out to PowerShell. */
const WINDOWS_KILL_TIMEOUT_MS = 15_000;

const execFileAsync = promisify(execFile);

function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Confirm the port speaks CDP rather than belonging to some unrelated service,
 * so a port clash surfaces as a clear message instead of a Playwright timeout.
 */
async function readBrowserVersion(port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return;
    }
    const version = (await response.json()) as { Browser?: string };
    return version.Browser;
  } catch {
    return;
  }
}

type SpawnOutcome = {
  /** The browser could not be started at all — a bad executable path, say. */
  error?: Error;
  /** The process we started is gone. Harmless once the port is up. */
  exited?: boolean;
  /** Kept so a browser that never became reachable can be cleaned up. */
  child?: ChildProcess;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnBrowser(config: CdpLaunchConfig): SpawnOutcome {
  const args = [
    `--remote-debugging-port=${config.port}`,
    `--user-data-dir=${config.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(config.headless ? ['--headless=new'] : []),
    ...(config.args ?? []),
    'about:blank',
  ];

  cdpLaunchDebug(`spawning ${config.executablePath} ${args.join(' ')}`);

  // detached + ignored stdio on purpose: the browser must outlive a server
  // restart, and anything it writes to stdout would corrupt the MCP JSON-RPC
  // stream we share with the client.
  const child = spawn(config.executablePath, args, {
    detached: true,
    stdio: 'ignore',
  });
  // Reported back rather than only logged: a bad executable path fails here
  // straight away, and without this the caller would poll for the full timeout
  // and then blame the profile directory.
  const outcome: SpawnOutcome = {};
  child.on('error', (error) => {
    cdpLaunchDebug(`spawn failed: ${error.message}`);
    outcome.error = error;
  });
  child.on('exit', (code) => {
    cdpLaunchDebug(`browser process exited with code ${code}`);
    outcome.exited = true;
  });
  outcome.child = child;
  child.unref();
  return outcome;
}

/**
 * Poll until the spawned browser answers on its debugging port, or the deadline
 * passes. Written as recursion rather than a loop so each attempt is a fresh
 * tick instead of an awaited iteration. If the process we started exits first,
 * only `HANDOFF_GRACE_MS` more is allowed, and never past the deadline.
 */
async function waitForBrowser(
  port: number,
  deadline: number,
  outcome: SpawnOutcome
): Promise<string | undefined> {
  if (outcome.error || Date.now() >= deadline) {
    return;
  }
  await sleep(POLL_INTERVAL_MS);
  if (await isPortOpen(port)) {
    const version = await readBrowserVersion(port);
    if (version) {
      return version;
    }
  } else if (outcome.exited) {
    // Our process is gone and nothing has taken the port yet. Give a browser it
    // handed off to a short time to open it, but not the full timeout: if
    // nothing does, waiting longer would only delay the same answer. The
    // earlier of the two limits wins on every pass, so the grace period starts
    // at the first poll that sees the exit and does not slide forward after it.
    return await waitForBrowser(
      port,
      Math.min(deadline, Date.now() + HANDOFF_GRACE_MS),
      outcome
    );
  }
  return await waitForBrowser(port, deadline, outcome);
}

/**
 * A browser on the far side of the WSL boundary, which no signal can reach.
 * The Linux process we hold is a stub: killing it, even with SIGKILL, leaves
 * the whole Windows process tree running.
 */
function isForeignWindowsBinary(executablePath: string): boolean {
  return (
    process.platform !== 'win32' &&
    executablePath.toLowerCase().endsWith('.exe')
  );
}

/**
 * Signal the process *group*, not the child. `child.kill()` reaches only the
 * direct child, so any helper the launcher spawned outlives it.
 */
function killProcessGroup(outcome: SpawnOutcome): void {
  const { child } = outcome;
  if (!child?.pid || outcome.exited) {
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
}

const REGEX_SPECIAL_CHARACTERS = /[.*+?^${}()|[\]\\]/g;
const HAS_WHITESPACE = /\s/;
const TRAILING_BACKSLASHES = /\\+$/;

function escapeForRegex(text: string): string {
  return text.replace(REGEX_SPECIAL_CHARACTERS, '\\$&');
}

/**
 * Regular expression source matching our `--user-data-dir` argument in a
 * Windows command line, and nobody else's. It is written to mean the same in
 * JavaScript and in .NET (which is what PowerShell's `-match` uses), so the
 * tests can run it here, and it is matched case-insensitively like the file
 * system.
 *
 * The match has to cover the whole argument, because this is used to
 * force-kill whatever it finds. A plain substring test also matches a browser
 * whose profile path merely *starts* with ours — `C:\Users\me\agent-1` matches
 * `C:\Users\me\agent-1-extra`. Ending the match at "a space or a quote" is not
 * enough either: a path containing a space is quoted as a whole, so
 * `"--user-data-dir=C:\Users\me\agent extra"` has a space right after
 * `C:\Users\me\agent`. The argument therefore has to start after whitespace
 * (which rules out the quoted forms of a longer path) and end at the closing
 * quote or at whitespace. Two quoting styles exist: the whole argument quoted,
 * as Node does when it starts the browser, and only the value quoted, as the
 * browser does for the child processes it starts. An unquoted argument cannot
 * contain a space, so that form is only accepted for a path without one. Inside
 * quotes, Windows writes a backslash at the end of the value twice, so the
 * quoted forms take that spelling.
 */
export function userDataDirArgumentPattern(userDataDir: string): string {
  const bare = escapeForRegex(userDataDir);
  const quoted = escapeForRegex(
    userDataDir.replace(TRAILING_BACKSLASHES, '$&$&')
  );
  const forms = [`"--user-data-dir=${quoted}"`, `--user-data-dir="${quoted}"`];
  if (!HAS_WHITESPACE.test(userDataDir)) {
    forms.push(`--user-data-dir=${bare}`);
  }
  return `(?<=\\s)(?:${forms.join('|')})(?=\\s|$)`;
}

/**
 * Stop the Windows browser by matching the profile directory we gave it.
 * `userDataDirArgumentPattern` explains why the match is as strict as it is.
 * Exported for the test that runs it against real processes.
 */
export async function killWindowsBrowser(
  config: CdpLaunchConfig
): Promise<boolean> {
  const image = basename(config.executablePath);
  const matchesOurProfile = '$_.CommandLine -match $env:CDP_LAUNCH_PATTERN';
  const survivors =
    'Get-CimInstance Win32_Process -Filter "Name=\'$env:CDP_LAUNCH_IMAGE\'" | ' +
    `Where-Object { $_.CommandLine -and (${matchesOurProfile}) }`;
  const script =
    `${survivors} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; ` +
    `Start-Sleep -Milliseconds 500; (${survivors} | Measure-Object).Count`;

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        timeout: WINDOWS_KILL_TIMEOUT_MS,
        // Passed through the environment so a profile path containing quotes
        // or backslashes cannot break out into the script. WSLENV is what
        // actually carries them across the boundary — without naming them
        // there, a Windows process started from WSL sees neither, and the
        // filter silently matches nothing.
        env: {
          ...process.env,
          CDP_LAUNCH_IMAGE: image,
          CDP_LAUNCH_PATTERN: userDataDirArgumentPattern(config.userDataDir),
          WSLENV: [process.env.WSLENV, 'CDP_LAUNCH_IMAGE', 'CDP_LAUNCH_PATTERN']
            .filter(Boolean)
            .join(':'),
        },
      }
    );
    // The surviving count is the script's last line. Compare it as a number:
    // a string test would read "20" as success.
    const remaining = Number(stdout.trim().split('\n').pop());
    return remaining === 0;
  } catch (error) {
    cdpLaunchDebug(`windows cleanup failed: ${String(error)}`);
    return false;
  }
}

/**
 * Stop a browser that never became reachable, so a failing setup does not leave
 * one running. Returns whether the browser is known to be gone — the caller
 * says so in its error rather than claiming a cleanup that may not have
 * happened.
 */
async function discardBrowser(
  config: CdpLaunchConfig,
  outcome: SpawnOutcome
): Promise<boolean> {
  if (!outcome.child || outcome.exited) {
    return true;
  }

  killProcessGroup(outcome);

  if (!isForeignWindowsBinary(config.executablePath)) {
    cdpLaunchDebug('stopped the unreachable browser we started');
    return true;
  }

  const stopped = await killWindowsBrowser(config);
  cdpLaunchDebug(
    stopped
      ? 'stopped the unreachable Windows browser we started'
      : 'could not confirm the Windows browser was stopped'
  );
  return stopped;
}

/** Retry the version read while something is holding the port. */
async function waitForBrowserVersion(
  port: number,
  deadline: number
): Promise<string | undefined> {
  const version = await readBrowserVersion(port);
  if (version || Date.now() >= deadline) {
    return version;
  }
  await sleep(POLL_INTERVAL_MS);
  return await waitForBrowserVersion(port, deadline);
}

/**
 * Make sure a CDP-speaking browser is listening on the configured port, and
 * return the endpoint to connect to.
 *
 * An already-running browser on that port is reused as-is — that is what lets
 * several servers (or several agents) share one browser, and what keeps the
 * browser alive across server restarts.
 */
export async function ensureCdpBrowser(
  config: CdpLaunchConfig
): Promise<string> {
  const endpoint = `http://127.0.0.1:${config.port}`;

  if (await isPortOpen(config.port)) {
    // Retry rather than judge on one read: a browser another server has just
    // spawned binds the port before it starts answering on it, and calling that
    // "not a CDP endpoint" would abort a perfectly good shared-browser setup.
    const version = await waitForBrowserVersion(
      config.port,
      Date.now() + REUSE_PROBE_TIMEOUT_MS
    );
    if (!version) {
      throw new Error(
        `Port ${config.port} is already in use by something that is not a CDP endpoint. ` +
          'Free the port or pick another one with --cdp-launch-port.'
      );
    }
    cdpLaunchDebug(`reusing ${version} on ${endpoint}`);
    return endpoint;
  }

  const outcome = spawnBrowser(config);

  const startupTimeoutMs = config.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const version = await waitForBrowser(
    config.port,
    Date.now() + startupTimeoutMs,
    outcome
  );
  if (version) {
    cdpLaunchDebug(`${version} ready on ${endpoint}`);
    return endpoint;
  }

  if (outcome.error) {
    throw new Error(
      `Could not start the browser at ${config.executablePath}: ${outcome.error.message}`
    );
  }

  if (outcome.exited) {
    throw new Error(
      `The browser at ${config.executablePath} exited without opening a CDP endpoint on ` +
        `port ${config.port}. The user data directory (${config.userDataDir}) is most likely ` +
        'already open in another browser window, so the launch handed off to that instance ' +
        'and exited. Close that window, or give this server a directory of its own with ' +
        '--cdp-launch-user-data-dir.'
    );
  }

  // Reached only when the port never opened, so this process is ours and is
  // serving nobody. Without this a retried tool call spawns another one, and a
  // WSL server in NAT networking mode — where the Windows browser starts fine
  // but its loopback is not ours to reach — accumulates a stray window per try.
  const stopped = await discardBrowser(config, outcome);
  const leftBehind = stopped
    ? ''
    : ` A browser process may still be running against ${config.userDataDir}; close that window before retrying.`;

  throw new Error(
    `Browser at ${config.executablePath} did not open a CDP endpoint on port ${config.port} ` +
      `within ${startupTimeoutMs / 1000}s. Common causes: the user data directory ` +
      `(${config.userDataDir}) is already open in another browser window, so the launch handed ` +
      'off to that instance; the path is not in a form the browser understands (a Windows ' +
      'binary needs a Windows-style profile path such as ' +
      'C:\\Users\\<you>\\AppData\\Local\\fast-playwright-mcp\\cdp-profile-9222); or the ' +
      'browser is listening on the other side of a network boundary — driving a Windows ' +
      'browser from WSL needs mirrored networking, since in the default NAT mode 127.0.0.1 ' +
      "is the WSL VM's own loopback and not the Windows one." +
      leftBehind
  );
}
