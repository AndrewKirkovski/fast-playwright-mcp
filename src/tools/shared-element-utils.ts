import type * as playwright from 'playwright';
import { TIMEOUTS } from '../config/constants.js';
import type { Response } from '../response.js';
import type { Tab } from '../tab.js';
import type { ElementSelector } from '../types/selectors.js';

/**
 * Shared result from element resolution
 */
export interface ElementResolutionResult {
  locator: playwright.Locator;
}

/**
 * Resolves element selectors and handles common error scenarios.
 * Iframe-match notices are emitted centrally (the resolver reports matches to
 * the Tab; the defineTabTool wrapper drains them into the response), so this
 * helper just resolves and returns the first hit.
 * @param tab The browser tab
 * @param selectors Array of element selectors to resolve
 * @param errorMessage Custom error message prefix for failures
 * @param diveInIframes When true, also search child iframes (default false)
 * @param waitMs How long to wait for an element that is not there yet. Actions
 *   wait for the action limit, as Playwright does. A reading tool passes 0 and
 *   reports what is on the page now.
 * @returns The first successfully resolved locator (+ frame info if in an iframe)
 */
export async function resolveFirstElement(
  tab: Tab,
  selectors: ElementSelector[],
  errorMessage = 'Failed to resolve element selectors',
  diveInIframes = false,
  waitMs: number = TIMEOUTS.DEFAULT_PAGE_TIMEOUT
): Promise<ElementResolutionResult> {
  const resolutionResults = await tab.resolveElementLocators(selectors, {
    diveInIframes,
    waitMs,
  });
  const successfulResults = resolutionResults.filter(
    (r) => r.locator && !r.error
  );

  if (successfulResults.length === 0) {
    const errors = resolutionResults
      .map((r) => r.error || 'Unknown error')
      .join(', ');
    throw new Error(`${errorMessage}: ${errors}`);
  }

  return { locator: successfulResults[0].locator };
}

/**
 * Handles snapshot capturing based on expectation parameters
 * @param tab The browser tab
 * @param expectation The expectation object that may contain snapshot settings
 * @param response The tool response to update with snapshot
 */
export async function handleSnapshotExpectation(
  tab: Tab,
  expectation:
    | {
        includeSnapshot?: boolean;
        waitFor?: string;
        snapshotOptions?: { selector?: string; maxLength?: number };
      }
    | undefined,
  response: Response
): Promise<void> {
  // What the caller named comes first: the snapshot shows the state after it.
  if (expectation?.waitFor) {
    await response.waitForNamed();
  }
  if (expectation?.includeSnapshot) {
    const { selector, maxLength } = expectation.snapshotOptions ?? {};
    const newSnapshot =
      selector || maxLength
        ? await tab.capturePartialSnapshot(selector, maxLength)
        : await tab.captureSnapshot();
    response.setTabSnapshot(newSnapshot);
  }
}

/**
 * Resolves two separate selector arrays for drag operations
 * @param tab The browser tab
 * @param startSelectors Array of start element selectors
 * @param endSelectors Array of end element selectors
 * @returns Object with start and end locators
 */
export async function resolveDragElements(
  tab: Tab,
  startSelectors: ElementSelector[],
  endSelectors: ElementSelector[],
  diveInIframes = false
): Promise<{
  startLocator: playwright.Locator;
  endLocator: playwright.Locator;
}> {
  const [startResults, endResults] = await Promise.all([
    tab.resolveElementLocators(startSelectors, {
      diveInIframes,
      waitMs: TIMEOUTS.DEFAULT_PAGE_TIMEOUT,
    }),
    tab.resolveElementLocators(endSelectors, {
      diveInIframes,
      waitMs: TIMEOUTS.DEFAULT_PAGE_TIMEOUT,
    }),
  ]);

  const startSuccessful = startResults.filter((r) => r.locator && !r.error);
  const endSuccessful = endResults.filter((r) => r.locator && !r.error);

  if (startSuccessful.length === 0) {
    const errors = startResults
      .map((r) => r.error || 'Unknown error')
      .join(', ');
    throw new Error(`Failed to resolve start element selectors: ${errors}`);
  }

  if (endSuccessful.length === 0) {
    const errors = endResults.map((r) => r.error || 'Unknown error').join(', ');
    throw new Error(`Failed to resolve end element selectors: ${errors}`);
  }

  return {
    startLocator: startSuccessful[0].locator,
    endLocator: endSuccessful[0].locator,
  };
}
