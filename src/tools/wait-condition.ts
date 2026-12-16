import type * as playwright from 'playwright';
import { TIMEOUTS } from '../config/constants.js';
import type { Tab } from '../tab.js';

/**
 * What a caller can name to wait for after an action (`expectation.waitFor`,
 * also accepted by `browser_wait_for`). One string, so that the schema of the
 * 33 tools that carry an expectation stays small:
 *
 *   text:Saved           the text is visible
 *   textGone:Loading     the text is not visible any more
 *   element:#done        an element is visible (any Playwright selector)
 *   url:/done            the page address contains the text
 *   dialog               a dialog opened
 *
 * A text or an element can be in any frame of the page: the caller names what
 * happens, not where. textGone means gone from all frames.
 *
 * The page sends no signal for a timer that it sets itself, for example an
 * alert after a short delay. The caller names such an effect here. Without a
 * name, it shows in the next answer.
 */
export type WaitCondition =
  | { kind: 'text' | 'textGone' | 'element' | 'url'; value: string }
  | { kind: 'dialog' };

const FORMS = 'text:..., textGone:..., element:..., url:... or dialog';

export function parseWaitFor(spec: string): WaitCondition {
  const trimmed = spec.trim();
  if (trimmed === 'dialog') {
    return { kind: 'dialog' };
  }
  const colon = trimmed.indexOf(':');
  const kind = colon > 0 ? trimmed.slice(0, colon) : '';
  const value = colon > 0 ? trimmed.slice(colon + 1) : '';
  if (
    (kind === 'text' ||
      kind === 'textGone' ||
      kind === 'element' ||
      kind === 'url') &&
    value
  ) {
    return { kind, value };
  }
  throw new Error(`Invalid waitFor "${spec}". Use ${FORMS}.`);
}

export type WaitOutcome = 'met' | 'limit' | 'interrupted';

/**
 * Wait until the condition holds. A dialog that opens while the page waits
 * for something else ends the wait ('interrupted'): the page is blocked, and
 * the answer shows the dialog. A condition that does not hold within the limit
 * ends as 'limit'. A bad selector or a closed page throws.
 */
export async function waitForCondition(
  tab: Tab,
  condition: WaitCondition,
  limitMs: number = TIMEOUTS.COMPLETION_LIMIT
): Promise<WaitOutcome> {
  const hasDialog = () => tab.modalStates().some((s) => s.type === 'dialog');
  if (condition.kind === 'dialog' && hasDialog()) {
    return 'met';
  }
  if (tab.modalStates().length) {
    return 'interrupted';
  }
  let onModal: () => void = () => {
    // Replaced below
  };
  const modal = new Promise<'modal'>((resolve) => {
    onModal = () => resolve('modal');
    tab.on('modalState', onModal);
  });
  try {
    const outcome = await Promise.race([
      waitForPage(tab, condition, limitMs).then(
        () => 'met' as const,
        (error) => {
          if (isTimeout(error)) {
            return 'limit' as const;
          }
          throw error;
        }
      ),
      modal,
    ]);
    if (outcome === 'modal') {
      return condition.kind === 'dialog' && hasDialog() ? 'met' : 'interrupted';
    }
    return outcome;
  } finally {
    tab.off('modalState', onModal);
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

type Find = (frame: playwright.Frame) => playwright.Locator;

// Hidden copies of a text are common, so only visible matches count.
const firstVisible = (find: Find, frame: playwright.Frame) =>
  find(frame).filter({ visible: true }).first();

/**
 * Wait until a match is visible in any frame, also in a frame that comes later.
 * The wait in the main frame decides about the errors: the limit, a bad
 * selector or a closed page. A child frame can only end the wait with a match.
 */
export async function visibleInAnyFrame(
  page: playwright.Page,
  find: Find,
  timeout: number
): Promise<void> {
  const deadline = Date.now() + timeout;
  const wait = (frame: playwright.Frame) =>
    firstVisible(find, frame).waitFor({
      state: 'visible',
      timeout: Math.max(1, deadline - Date.now()),
    });
  let onFrame: (frame: playwright.Frame) => void = () => {
    // Replaced below
  };
  try {
    await new Promise<void>((resolve, reject) => {
      onFrame = (frame) => {
        wait(frame).then(resolve, () => {
          // No match in this frame, or the frame went away.
        });
      };
      page.on('frameattached', onFrame);
      for (const frame of page.frames()) {
        if (frame !== page.mainFrame()) {
          onFrame(frame);
        }
      }
      wait(page.mainFrame()).then(resolve, reject);
    });
  } finally {
    page.off('frameattached', onFrame);
  }
}

/**
 * Wait until no frame has a visible match. A frame that goes away has none. The
 * text can move to another frame during the wait, so a last look at all frames
 * decides.
 */
export async function goneFromAllFrames(
  page: playwright.Page,
  find: Find,
  timeout: number
): Promise<void> {
  const deadline = Date.now() + timeout;
  const eachFrame = <T>(
    ask: (match: playwright.Locator) => Promise<T>,
    gone: T
  ): Promise<T[]> =>
    Promise.all(
      page.frames().map(async (frame) => {
        try {
          return await ask(firstVisible(find, frame));
        } catch (error) {
          if (frame === page.mainFrame() || isTimeout(error)) {
            throw error;
          }
          return gone;
        }
      })
    );
  await eachFrame<void>(
    (match) =>
      match.waitFor({ state: 'hidden', timeout: Math.max(1, timeout) }),
    undefined
  );
  const counts = await eachFrame((match) => match.count(), 0);
  if (counts.some((count) => count > 0)) {
    await goneFromAllFrames(page, find, deadline - Date.now());
  }
}

async function dialogOpens(tab: Tab, timeout: number): Promise<void> {
  let end: () => void = () => {
    // Replaced below
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (message: string, name: string) => () => {
        const error = new Error(message);
        error.name = name;
        reject(error);
      };
      const timer = setTimeout(
        fail('No dialog opened', 'TimeoutError'),
        timeout
      );
      const onGone = fail('The page closed or crashed', 'Error');
      const onModal = () => resolve();
      tab.on('modalState', onModal);
      tab.page.on('close', onGone);
      tab.page.on('crash', onGone);
      end = () => {
        clearTimeout(timer);
        tab.off('modalState', onModal);
        tab.page.off('close', onGone);
        tab.page.off('crash', onGone);
      };
    });
  } finally {
    end();
  }
}

async function waitForPage(
  tab: Tab,
  condition: WaitCondition,
  timeout: number
): Promise<void> {
  const { page } = tab;
  switch (condition.kind) {
    case 'text':
      await visibleInAnyFrame(
        page,
        (frame) => frame.getByText(condition.value),
        timeout
      );
      return;
    case 'textGone':
      await goneFromAllFrames(
        page,
        (frame) => frame.getByText(condition.value),
        timeout
      );
      return;
    case 'element':
      await visibleInAnyFrame(
        page,
        (frame) => frame.locator(condition.value),
        timeout
      );
      return;
    case 'url':
      await page.waitForURL((url) => url.href.includes(condition.value), {
        timeout,
        waitUntil: 'commit',
      });
      return;
    case 'dialog':
      await dialogOpens(tab, timeout);
      return;
    default:
      throw new Error('Unknown waitFor');
  }
}

/** How the answer line goes on for a condition that did not hold. */
export const OUTCOME_NOTES = {
  limit: `did not hold within its limit of ${TIMEOUTS.COMPLETION_LIMIT / 1000} s.`,
  interrupted:
    'ended early, because a dialog or a file chooser opened and blocks the page.',
} as const;
