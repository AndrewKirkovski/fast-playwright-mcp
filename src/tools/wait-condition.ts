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

async function waitForPage(
  tab: Tab,
  condition: WaitCondition,
  timeout: number
): Promise<void> {
  const { page } = tab;
  switch (condition.kind) {
    case 'text':
      await page
        .getByText(condition.value)
        .first()
        .waitFor({ state: 'visible', timeout });
      return;
    case 'textGone':
      await page
        .getByText(condition.value)
        .first()
        .waitFor({ state: 'hidden', timeout });
      return;
    case 'element':
      await page
        .locator(condition.value)
        .first()
        .waitFor({ state: 'visible', timeout });
      return;
    case 'url':
      await page.waitForURL((url) => url.href.includes(condition.value), {
        timeout,
        waitUntil: 'commit',
      });
      return;
    case 'dialog':
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          tab.off('modalState', onDialog);
          const error = new Error('No dialog opened');
          error.name = 'TimeoutError';
          reject(error);
        }, timeout);
        const onDialog = () => {
          clearTimeout(timer);
          tab.off('modalState', onDialog);
          resolve();
        };
        tab.on('modalState', onDialog);
      });
      return;
    default:
      throw new Error('Unknown waitFor');
  }
}

/** The answer line for a condition that did not hold within the limit. */
export function limitNote(spec: string): string {
  return `Note: waitFor "${spec}" did not hold within its limit of ${TIMEOUTS.COMPLETION_LIMIT / 1000} s.`;
}
