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
 * Persistent profile selection when more than one server wants a browser in the
 * same workspace — the multi-agent case.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  CLAIM_FILE,
  contextFactory,
  isProfileLocked,
  sanitizeProfileName,
  takeProfileClaim,
} from '../src/browser-context-factory.js';
import { resolveConfig } from '../src/config.js';
import { expect, test } from './fixtures.js';

/** A fallback profile directory: the base name plus a double-dash slot. */
const FALLBACK_SLOT = /mcp-[\w.-]+?--2\b/;
/** The end of a fallback slot directory: a double dash and a number. */
const SLOT_DIRECTORY = /--\d+$/;
/** The fingerprint every sanitized profile name ends in: the first seven hex
 *  characters of a hash of the original name, after a dot. A name with nothing
 *  left once cleaned is the fingerprint alone. */
const NAME_FINGERPRINT = /(?:^|\.)[0-9a-f]{7}$/;
/** Every profile directory starts with this, whatever the profile is called. */
const PROFILE_DIRECTORY = /^mcp-/;
// The refusal also has to name the hidden claim file, because a claim kept alive
// by a reused process id is otherwise impossible for the user to find.
const PINNED_REFUSAL =
  /told to use via profile[\s\S]*Delete the \.mcp-profile-claim file/;

/** Build a factory for the engine the current project runs, so `ftest`/`wtest`
 *  exercise their own profile locking rather than silently launching Chromium. */
function makeFactory(browserName: BrowserName, profile?: string) {
  return contextFactory(
    resolveConfig({
      browser: { browserName, profile, launchOptions: { headless: true } },
    })
  );
}

type BrowserName = 'chromium' | 'firefox' | 'webkit';

/** The project's browser, defaulting to what the server itself defaults to. */
function engineOf(mcpBrowser: string | undefined): BrowserName {
  if (mcpBrowser === 'firefox' || mcpBrowser === 'webkit') {
    return mcpBrowser;
  }
  return 'chromium';
}

test.beforeEach(() => {
  // Most of these launch two or three real browsers; under full-suite
  // parallelism a single launch can approach the default 30s budget, so give
  // them room. The pure-claim tests finish in milliseconds regardless.
  test.slow();
  // Each test gets its own profile root, so slot numbering starts clean.
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = test.info().outputPath('profiles');
});

test('a second server falls back to its own profile and says so', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const first = await makeFactory(engine).createContext(
    clientInfo,
    new AbortController().signal
  );
  expect(first.notice).toBeUndefined();

  const second = await makeFactory(engine).createContext(
    clientInfo,
    new AbortController().signal
  );
  try {
    // It has to say which profile it landed on, that state is not shared, and
    // what to do instead.
    expect(second.notice).toContain('is in use by another server');
    expect(second.notice).toMatch(FALLBACK_SLOT);
    expect(second.notice).toContain('--isolated');
    expect(second.notice).toContain('--profile');
  } finally {
    await first.close();
    await second.close();
  }
});

test('two clients of one server never land on the same profile', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  // One factory, two clients starting together — the HTTP-transport shape. The
  // lockfile cannot separate them: it does not exist until the first browser has
  // been running for a moment, so only the server's own record of what it has
  // handed out keeps them apart.
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const shared = makeFactory(engine);
  const [one, two] = await Promise.all([
    shared.createContext(clientInfo, new AbortController().signal),
    shared.createContext(clientInfo, new AbortController().signal),
  ]);
  try {
    expect(one.userDataDir).toBeTruthy();
    expect(two.userDataDir).not.toBe(one.userDataDir);
    // Exactly one of them moved, and that one was told.
    expect([one.notice, two.notice].filter(Boolean)).toHaveLength(1);
  } finally {
    await one.close();
    await two.close();
  }
});

test('a session that fell back keeps its profile when the context is recreated', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const holder = await makeFactory(engine).createContext(
    clientInfo,
    new AbortController().signal
  );
  const moved = makeFactory(engine);
  const first = await moved.createContext(
    clientInfo,
    new AbortController().signal
  );
  const fallbackDir = first.userDataDir;
  expect(fallbackDir).toMatch(FALLBACK_SLOT);

  // Its context goes away, and the profile it was displaced from frees up. It
  // must not drift back onto the default and strand what it signed into.
  await first.close();
  await holder.close();
  const second = await moved.createContext(
    { ...clientInfo, preferredUserDataDir: fallbackDir },
    new AbortController().signal
  );
  try {
    expect(second.userDataDir).toBe(fallbackDir);
    expect(second.notice).toBeUndefined();
  } finally {
    await second.close();
  }
});

test('--profile gives each agent its own persistent directory', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const one = await makeFactory(engine, 'agent-one').createContext(
    clientInfo,
    new AbortController().signal
  );
  const two = await makeFactory(engine, 'agent-two').createContext(
    clientInfo,
    new AbortController().signal
  );
  try {
    // Named profiles do not contend, so neither had to fall back.
    expect(one.notice).toBeUndefined();
    expect(two.notice).toBeUndefined();
  } finally {
    await one.close();
    await two.close();
  }
});

test('a named profile that is taken fails instead of silently moving', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const held = await makeFactory(engine, 'pinned').createContext(
    clientInfo,
    new AbortController().signal
  );
  try {
    // The point of naming a profile is getting that profile's state back, so
    // quietly handing over a different one would defeat it. It has to be
    // refused by the pre-check — naming the profile as the reason — rather than
    // deflected into the running browser by a launch that then fails.
    await expect(
      makeFactory(engine, 'pinned').createContext(
        clientInfo,
        new AbortController().signal
      )
    ).rejects.toThrow(PINNED_REFUSAL);
  } finally {
    await held.close();
  }
});

test('profile names that clean to the same text stay separate', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  // "agent 1" and "agent/1" both sanitize to "agent-1"; if that were the whole
  // directory name, the second agent would collide with the first and be
  // refused, having asked for a profile of its own.
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const one = await makeFactory(engine, 'agent 1').createContext(
    clientInfo,
    new AbortController().signal
  );
  const two = await makeFactory(engine, 'agent/1').createContext(
    clientInfo,
    new AbortController().signal
  );
  try {
    expect(two.userDataDir).not.toBe(one.userDataDir);
    expect(two.notice).toBeUndefined();
  } finally {
    await one.close();
    await two.close();
  }
});

test('a profile name can never claim a fallback slot directory', () => {
  // Fallback profiles are `base--{n}` and a named profile lives in the same
  // folder, so `--profile 2` must not come out as one of them: the named agent,
  // promised no contention, would lose the directory to the first fallback.
  // What prevents that is the fingerprint every name ends in. A slot ends in
  // digits after a double dash; a name ends in seven hex characters after a dot
  // (or is just those, when nothing of it survives cleaning), whatever the name
  // looked like. No browser is needed to check it.
  const names = [
    '2',
    '-2',
    '--2',
    'x--2',
    'x--',
    '--',
    // Two names alike in their first 64 characters clean to the same text, so
    // only the hash of the original keeps them apart.
    'a'.repeat(70),
    'a'.repeat(71),
    // These two clean to "agent-1" as well.
    'agent 1',
    'agent/1',
  ];
  const results = new Set<string>();
  for (const name of names) {
    const result = sanitizeProfileName(name);
    expect(result, name).not.toMatch(SLOT_DIRECTORY);
    expect(result, name).toMatch(NAME_FINGERPRINT);
    results.add(result);
  }
  // Different names never share a directory.
  expect(results.size).toBe(names.length);
  // The same name always gives the same directory, or a profile could not be
  // picked up again on the next run.
  expect(sanitizeProfileName('agent 1')).toBe(sanitizeProfileName('agent 1'));
});

test('a running browser makes its profile read as locked', async ({
  mcpBrowser,
}) => {
  // The positive case, and the one that decides whether a second agent falls
  // back or collides. It needs a real browser: the lock is a file the engine
  // holds with no sharing, or a symlink naming its process, and neither can be
  // faked by writing a file from here.
  const engine = engineOf(mcpBrowser);
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const running = await makeFactory(engine).createContext(
    clientInfo,
    new AbortController().signal
  );
  const dir = running.userDataDir as string;
  try {
    // WebKit takes no lock at all, which is why concurrent WebKit agents need
    // --isolated or --profile; the others must be detectable while running.
    expect(isProfileLocked(dir, engine)).toBe(engine !== 'webkit');
  } finally {
    await running.close();
  }
  // Once the browser is gone the profile is free again, leftover file or not.
  expect(isProfileLocked(dir, engine)).toBe(false);
});

test('the claim keeps two servers off one profile without any browser', async () => {
  // The mechanism the whole design rests on, isolated from the engine locks:
  // the first claim on a fresh directory wins, a second is refused. No browser,
  // so this is the same on every engine — including WebKit, which has no lock of
  // its own to be doing the work here.
  const dir = test.info().outputPath('claimed');
  await fs.mkdir(dir, { recursive: true });

  expect(takeProfileClaim(dir)).toBe(true);
  expect(takeProfileClaim(dir)).toBe(false);
});

test('a live claim owned by another user is not stolen', async () => {
  // process.kill(pid, 0) on a process we do not own throws EPERM, which means
  // alive — the claim must be kept, not reclaimed. Windows-only because it needs
  // a known unkillable foreign pid; the System process (4) is one.
  test.skip(
    process.platform !== 'win32',
    'needs a known foreign live pid; System (4) is Windows-only'
  );
  const dir = test.info().outputPath('foreign');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, CLAIM_FILE), '4');

  expect(takeProfileClaim(dir)).toBe(false);
});

test('a claim left by a dead process is reclaimed; a live one is not', async () => {
  // Crash recovery — a server that was killed cannot release its claim, so the
  // next server has to recognise the leftover and take over. Without this a
  // single SIGKILL would make a workspace's default profile unusable forever.
  const dir = test.info().outputPath('crashed');
  await fs.mkdir(dir, { recursive: true });
  const claimPath = path.join(dir, CLAIM_FILE);

  // A pid that is not running: the largest pid is not in use on a fresh machine,
  // and the reclaim path only cares that process.kill(pid, 0) throws ESRCH.
  await fs.writeFile(claimPath, '2147483646');
  expect(takeProfileClaim(dir)).toBe(true);
  expect(await fs.readFile(claimPath, 'utf8')).toBe(String(process.pid));

  // Our own pid is alive, so a fresh attempt must be refused, not stolen.
  await fs.writeFile(claimPath, String(process.pid));
  expect(takeProfileClaim(dir)).toBe(false);
});

test('a claim naming pid 0 or a negative pid is not honoured forever', async () => {
  // process.kill(0)/kill(-n) target a process group and read as "alive", which
  // would pin the profile with no recovery. Both have to count as stale.
  const dir = test.info().outputPath('bad-pid');
  await fs.mkdir(dir, { recursive: true });
  const claimPath = path.join(dir, CLAIM_FILE);

  const checkReclaimed = async (bad: string) => {
    await fs.writeFile(claimPath, bad);
    expect(takeProfileClaim(dir), `pid ${JSON.stringify(bad)}`).toBe(true);
    await fs.rm(claimPath);
  };
  // Sequential on purpose — they share one claim path — but not a raw awaited
  // loop, which the linter forbids.
  await ['0', '-1', 'garbage', ''].reduce(
    (chain, bad) => chain.then(() => checkReclaimed(bad)),
    Promise.resolve()
  );
});

/** A pid that is not running, as in the reclaim test above. */
const DEAD_PID = '2147483646';

test('a reclaim already in progress holds off a second one', async () => {
  // Two servers finding the same dead claim must not both rewrite it. While one
  // holds the reclaim lock the other defers, and the dead claim is left alone.
  const dir = test.info().outputPath('reclaim-busy');
  await fs.mkdir(dir, { recursive: true });
  const claimPath = path.join(dir, CLAIM_FILE);
  await fs.writeFile(claimPath, DEAD_PID);
  await fs.writeFile(`${claimPath}.reclaim`, '');

  expect(takeProfileClaim(dir)).toBe(false);
  expect(await fs.readFile(claimPath, 'utf8')).toBe(DEAD_PID);
});

test('a reclaim lock abandoned by a dead server does not block forever', async () => {
  const dir = test.info().outputPath('reclaim-abandoned');
  await fs.mkdir(dir, { recursive: true });
  const claimPath = path.join(dir, CLAIM_FILE);
  const lockPath = `${claimPath}.reclaim`;
  await fs.writeFile(claimPath, DEAD_PID);
  await fs.writeFile(lockPath, '');
  const longAgo = new Date(Date.now() - 60 * 60_000);
  await fs.utimes(lockPath, longAgo, longAgo);

  expect(takeProfileClaim(dir)).toBe(true);
  expect(await fs.readFile(claimPath, 'utf8')).toBe(String(process.pid));
});

test('a reclaim leaves nothing behind but the new claim', async () => {
  // The old protocol moved the claim aside and cleaned up after itself; no
  // lock or tombstone file may be left behind now. The second half only covers
  // a claim that is plainly live and so never reaches the reclaim path; the
  // re-check under the lock needs two servers interleaving inside a few
  // microseconds and has no deterministic test.
  const dir = test.info().outputPath('reclaim-clean');
  await fs.mkdir(dir, { recursive: true });
  const claimPath = path.join(dir, CLAIM_FILE);

  await fs.writeFile(claimPath, DEAD_PID);
  expect(takeProfileClaim(dir)).toBe(true);
  expect(await fs.readdir(dir)).toEqual([CLAIM_FILE]);

  await fs.writeFile(claimPath, String(process.pid));
  expect(takeProfileClaim(dir)).toBe(false);
  expect(await fs.readdir(dir)).toEqual([CLAIM_FILE]);
});

test('a claim that cannot be read is held, not reclaimed', async () => {
  // Only "the file is gone" proves the owner let go. A directory in the claim's
  // place makes the read fail with EISDIR, which says nothing about the owner,
  // so the claim must be left alone rather than removed on a guess.
  const dir = test.info().outputPath('reclaim-unreadable');
  const claimPath = path.join(dir, CLAIM_FILE);
  await fs.mkdir(claimPath, { recursive: true });

  expect(takeProfileClaim(dir)).toBe(false);
  expect((await fs.stat(claimPath)).isDirectory()).toBe(true);
});

test('lock detection ignores other engines and untouched profiles', async () => {
  const dir = test.info().outputPath('lock-probe');
  await fs.mkdir(dir, { recursive: true });
  await Promise.all(
    ['lockfile', 'SingletonLock', 'parent.lock', 'lock'].map((name) =>
      fs.writeFile(path.join(dir, name), '')
    )
  );

  // WebKit takes no lock, so its profiles never read as locked however many
  // other engines' leftovers are lying in the directory.
  expect(isProfileLocked(dir, 'webkit')).toBe(false);

  // A profile no browser has ever touched has no marker to find.
  const empty = test.info().outputPath('never-used');
  await fs.mkdir(empty, { recursive: true });
  expect(isProfileLocked(empty, 'chromium')).toBe(false);
  expect(isProfileLocked(empty, 'firefox')).toBe(false);
});

test('profile names cannot escape the profiles directory', async ({
  mcpBrowser,
}) => {
  const engine = engineOf(mcpBrowser);
  const clientInfo = {
    name: 'test',
    version: '1',
    rootPath: test.info().title,
  };
  const root = test.info().outputPath('profiles');
  // The folder is named `mcp-<browser>-<hash>-<name>` before it is joined onto
  // the root, so the name's first `..` becomes part of that text
  // (`mcp-chromium-1a2b3c4-..`) and the next `..` only cancels it. Two levels
  // therefore stay inside the root even when the name is not cleaned; it takes
  // three to climb out of it, which is what this test needs to catch.
  const context = await makeFactory(engine, '../../../escaped').createContext(
    clientInfo,
    new AbortController().signal
  );
  try {
    // The profile is a direct child of the root. Uncleaned, it would be a
    // sibling of the root instead.
    const profileDir = context.userDataDir ?? '';
    expect(path.dirname(profileDir)).toBe(root);
    expect(path.basename(profileDir)).toMatch(PROFILE_DIRECTORY);
    // Nothing else was created in the root, or above it.
    const entries = await fs.readdir(root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain('escaped');
    const parent = await fs.readdir(path.dirname(root));
    expect(parent).toEqual([path.basename(root)]);
  } finally {
    await context.close();
  }
});

test('the client is told, once, when it landed on a fallback profile', async ({
  startClient,
  server,
}) => {
  // The half of this the user actually sees: the notice has to reach the client
  // through a tool response, on the call that created the browser.
  const { client: first } = await startClient();
  const firstResponse = await first.callTool({
    name: 'browser_navigate',
    arguments: { url: server.HELLO_WORLD },
  });
  expect(firstResponse.content?.[0].text).not.toContain('### Notice');

  const { client: second } = await startClient();
  const claimed = await second.callTool({
    name: 'browser_navigate',
    arguments: { url: server.HELLO_WORLD },
  });
  const claimedText = claimed.content?.[0].text as string;
  expect(claimedText).toContain('### Notice');
  expect(claimedText).toContain('is in use by another server');
  expect(claimedText).toContain('--isolated');

  // Said once: it describes a decision already made, so repeating it on every
  // later response would be noise.
  const next = await second.callTool({
    name: 'browser_navigate',
    arguments: { url: server.HELLO_WORLD },
  });
  expect(next.content?.[0].text).not.toContain('### Notice');
});
