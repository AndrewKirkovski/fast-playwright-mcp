import type * as playwright from 'playwright';
import { z } from 'zod';
import { TIMEOUTS } from '../config/constants.js';
import { expectationSchema } from '../schemas/expectation.js';
import { diveInIframesSchema } from '../types/selectors.js';
import { defineTool } from './tool.js';
import { goneFromAllFrames, visibleInAnyFrame } from './wait-condition.js';

// The same order and the same limit as the search in the top document.
async function waitInAllFrames(
  page: playwright.Page,
  { text, textGone }: { text?: string; textGone?: string }
): Promise<void> {
  const limit = TIMEOUTS.DEFAULT_PAGE_TIMEOUT;
  if (textGone) {
    await goneFromAllFrames(page, (frame) => frame.getByText(textGone), limit);
  }
  if (text) {
    await visibleInAnyFrame(page, (frame) => frame.getByText(text), limit);
  }
}

const wait = defineTool({
  capability: 'core',
  schema: {
    name: 'browser_wait_for',
    title: 'Wait for',
    description:
      'Wait for text to appear or disappear, a time to pass, or expectation.waitFor',
    inputSchema: z.object({
      time: z.number().optional().describe('Wait time in seconds'),
      text: z.string().optional(),
      textGone: z.string().optional(),
      diveInIframes: diveInIframesSchema,
      expectation: expectationSchema.describe('Page state after wait'),
    }),
    type: 'readOnly',
  },
  handle: async (context, params, response) => {
    if (
      !(
        params.text ||
        params.textGone ||
        params.time ||
        params.expectation?.waitFor
      )
    ) {
      throw new Error(
        'Either time, text, textGone or expectation.waitFor must be provided'
      );
    }

    if (params.time) {
      response.addCode(
        `await new Promise(f => setTimeout(f, ${params.time} * 1000));`
      );
      await new Promise((f) =>
        setTimeout(f, Math.min(30_000, (params.time ?? 0) * 1000))
      );
    }
    const tab = context.currentTabOrDie();
    if (params.diveInIframes) {
      await waitInAllFrames(tab.page, params);
    }
    const locator =
      params.text && !params.diveInIframes
        ? tab.page.getByText(params.text).first()
        : undefined;
    const goneLocator =
      params.textGone && !params.diveInIframes
        ? tab.page.getByText(params.textGone).first()
        : undefined;
    if (goneLocator) {
      response.addCode(
        `await page.getByText(${JSON.stringify(params.textGone)}).first().waitFor({ state: 'hidden' });`
      );
      await goneLocator.waitFor({ state: 'hidden' });
    }
    if (locator) {
      response.addCode(
        `await page.getByText(${JSON.stringify(params.text)}).first().waitFor({ state: 'visible' });`
      );
      await locator.waitFor({ state: 'visible' });
    }
    response.addResult(
      `Waited for ${params.text ?? params.textGone ?? params.time ?? params.expectation?.waitFor}`
    );
    response.setIncludeSnapshot();
  },
});
export default [wait];
