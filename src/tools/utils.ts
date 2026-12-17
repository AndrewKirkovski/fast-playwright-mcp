import type * as playwright from 'playwright';
import { TIMEOUTS } from '../config/constants.js';
import type { Tab } from '../tab.js';
import { toolsUtilsDebug } from '../utils/log.js';

// The requests that a page waits for before it shows its next state. Images,
// fonts, media, event streams, WebSockets and beacons are left out: the page
// does not wait for them, and some of them stay open on purpose.
const AWAITED_TYPES = new Set([
  'document',
  'stylesheet',
  'script',
  'xhr',
  'fetch',
]);
// Chromium never reports the end of a fetch whose body the page does not read.
// For these, the answer counts as arrived when its headers arrive. A document,
// a style sheet or a script is always read by the browser, so its end is the
// signal.
const ANSWER_ENDS_REQUEST = new Set(['xhr', 'fetch']);
const MAX_NAMED_REQUESTS = 3;
const QUERY_OR_HASH = /[?#].*$/;

// Pages where no render opportunity came in time and none ever came before. A
// browser that draws nothing (a headless engine without a compositor) does not
// run requestAnimationFrame, so the wait takes one turn of the page instead.
const pagesWithFrames = new WeakSet<playwright.Page>();
const pagesWithoutFrames = new WeakSet<playwright.Page>();

/**
 * Wait until what an action started has ended, then return the result of the
 * action. The end is a signal, never a time:
 * - no request that the page waits for is running (see AWAITED_TYPES),
 * - a page change that started has loaded (its images for at most
 *   TIMEOUTS.LOAD_STATE_TIMEOUT),
 * - and the page had one more render opportunity (two animation frames) to
 *   react to the last answer, in which it started nothing new. A request that
 *   starts and ends inside that time counts too: its answer can start the next.
 * The wait also ends when the page closes or crashes and when a dialog blocks
 * the page. TIMEOUTS.COMPLETION_LIMIT is the last exit for a page that never
 * gets quiet. When it is reached, the answer says what was still running.
 *
 * A timer that the page sets itself, for example an alert after 100 ms, sends
 * no signal. Such an effect shows in the next answer, or the caller names it
 * with `expectation.waitFor`.
 */
export async function waitForCompletion<R>(
  tab: Tab,
  callback: () => Promise<R>
): Promise<R> {
  const watch = new ActionWatch(tab);
  try {
    const result = await callback();
    await watch.untilQuiet();
    return result;
  } finally {
    watch.dispose();
  }
}

class ActionWatch {
  private readonly tab: Tab;
  private readonly page: playwright.Page;
  private readonly running = new Set<playwright.Request>();
  // Navigation requests whose page has not committed yet. WebKit can end the
  // request before it reports the new page, so the end of the request is not
  // the end of the change: the commit is.
  private readonly uncommitted = new Set<playwright.Request>();
  private loads = 0;
  // Counts what the page started. Two equal values around a turn mean that
  // nothing happened in it.
  private started = 0;
  private lastRequest: playwright.Request | undefined;
  private stopped = false;
  private limitReached = false;
  private stillRunning = '';
  private wake: () => void = () => {
    // Nobody waits yet
  };
  private resolveStopped: () => void = () => {
    // Replaced in the constructor
  };
  private readonly untilStopped: Promise<'stopped'>;
  private limit: ReturnType<typeof setTimeout> | undefined;

  constructor(tab: Tab) {
    this.tab = tab;
    this.page = tab.page;
    this.untilStopped = new Promise<'stopped'>((resolve) => {
      this.resolveStopped = () => resolve('stopped');
    });
    const { page } = this;
    page.on('request', this.onRequest);
    page.on('response', this.onResponse);
    page.on('requestfinished', this.onEnded);
    page.on('requestfailed', this.onFailed);
    page.on('download', this.onDownload);
    page.on('framenavigated', this.onNavigated);
    page.on('close', this.onGone);
    page.on('crash', this.onGone);
    tab.on('modalState', this.onGone);
  }

  dispose(): void {
    clearTimeout(this.limit);
    const { page } = this;
    page.off('request', this.onRequest);
    page.off('response', this.onResponse);
    page.off('requestfinished', this.onEnded);
    page.off('requestfailed', this.onFailed);
    page.off('download', this.onDownload);
    page.off('framenavigated', this.onNavigated);
    page.off('close', this.onGone);
    page.off('crash', this.onGone);
    this.tab.off('modalState', this.onGone);
    this.stop();
  }

  async untilQuiet(): Promise<void> {
    // The limit counts from the end of the action. An action can take longer
    // itself, for example a form whose fields appear one after the other.
    this.limit = setTimeout(() => {
      this.limitReached = true;
      this.stillRunning = this.describeRunning();
      this.stop();
    }, TIMEOUTS.COMPLETION_LIMIT);
    await this.untilQuietStep();
    if (this.limitReached) {
      this.tab.addNote(
        `Note: the wait after the action ended at its limit of ${TIMEOUTS.COMPLETION_LIMIT / 1000} s.${this.stillRunning ? ` Still running: ${this.stillRunning}.` : ''}`
      );
    }
  }

  private async untilQuietStep(): Promise<void> {
    await this.untilIdle();
    if (this.stopped) {
      return;
    }
    const before = this.started;
    await this.pageTurn();
    // The turn can show a request or a page change that the last answer
    // started. Then the action is not over, also when it ended already.
    if (!this.stopped && (this.busy() || this.started !== before)) {
      await this.untilQuietStep();
    }
  }

  private busy(): boolean {
    return (
      !this.stopped &&
      (this.running.size > 0 || this.uncommitted.size > 0 || this.loads > 0)
    );
  }

  private untilIdle(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wake = resolve;
      this.settle();
    });
  }

  private settle(): void {
    if (!this.busy()) {
      this.wake();
    }
  }

  private stop(): void {
    this.stopped = true;
    this.wake();
    this.resolveStopped();
  }

  private describeRunning(): string {
    const names = new Set<string>();
    if (this.loads > 0 || this.uncommitted.size > 0) {
      names.add('page load');
    }
    // Between two fast requests nothing runs. Then the last one is the reason.
    const requests =
      this.running.size === 0 && names.size === 0 && this.lastRequest
        ? [this.lastRequest]
        : this.running;
    for (const request of requests) {
      names.add(
        `${request.method()} ${request.url().replace(QUERY_OR_HASH, '').slice(0, 120)}`
      );
    }
    const all = [...names];
    const more = all.length - MAX_NAMED_REQUESTS;
    const shown = all.slice(0, MAX_NAMED_REQUESTS).join(', ');
    return more > 0 ? `${shown}, and ${more} more` : shown;
  }

  private readonly onRequest = (request: playwright.Request): void => {
    // A redirect makes a new request, which takes the place of the old one. Only
    // the last request of the chain can fail or change the page.
    const from = request.redirectedFrom();
    if (from) {
      this.running.delete(from);
      this.uncommitted.delete(from);
    }
    if (AWAITED_TYPES.has(request.resourceType())) {
      this.started++;
      this.lastRequest = request;
      this.running.add(request);
    }
    if (request.isNavigationRequest()) {
      this.uncommitted.add(request);
    }
  };

  private readonly onEnded = (request: playwright.Request): void => {
    this.running.delete(request);
    this.settle();
  };

  // A request that failed never emits 'requestfinished', and its page does not
  // change.
  private readonly onFailed = (request: playwright.Request): void => {
    this.uncommitted.delete(request);
    this.onEnded(request);
  };

  private readonly onResponse = (response: playwright.Response): void => {
    const request = response.request();
    if (ANSWER_ENDS_REQUEST.has(request.resourceType())) {
      this.onEnded(request);
    }
    // These answers to a navigation do not change the page.
    const status = response.status();
    const attachment = (
      response.headers()['content-disposition'] ?? ''
    ).startsWith('attachment');
    if (
      request.isNavigationRequest() &&
      (status === 204 || status === 205 || attachment)
    ) {
      this.uncommitted.delete(request);
      this.settle();
    }
  };

  // A download answers a navigation request, and the page does not change.
  private readonly onDownload = (download: playwright.Download): void => {
    for (const request of [...this.running, ...this.uncommitted]) {
      if (request.isNavigationRequest() && request.url() === download.url()) {
        this.running.delete(request);
        this.uncommitted.delete(request);
      }
    }
    this.settle();
  };

  private readonly onNavigated = (frame: playwright.Frame): void => {
    for (const request of this.uncommitted) {
      if (frameOf(request) === frame) {
        this.uncommitted.delete(request);
      }
    }
    if (frame.parentFrame()) {
      this.settle();
      return;
    }
    // Resolves at once for a change inside the document (pushState, hash). An
    // image that never comes holds back 'load'. The page works without it, so
    // the limit is the one of browser_navigate.
    this.started++;
    this.loads++;
    this.page
      .waitForLoadState('load', { timeout: TIMEOUTS.LOAD_STATE_TIMEOUT })
      .catch((error) => toolsUtilsDebug('Load state failed:', error))
      .finally(() => {
        this.loads--;
        this.settle();
      });
  };

  // The page closed or crashed, or a dialog blocks it. Nothing more to wait for.
  private readonly onGone = (): void => {
    this.stop();
  };

  // One render opportunity of the page: two animation frames. A page that is
  // hidden or covered draws no frames, and a page that goes hidden during the
  // wait stops waiting for them. Then one turn of the event loop of the page
  // stands in, through a message channel, which is not slowed down in the
  // background as a timer is.
  private async pageTurn(): Promise<void> {
    const { page } = this;
    const useFrames = !pagesWithoutFrames.has(page);
    let drew = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const evaluation = callOnPageNoTrace(page, (p) =>
      p.evaluate(renderOpportunity, useFrames)
    ).then(
      () => {
        drew = true;
        return 'done' as const;
      },
      (error) => {
        // The page changed under the call. The next round looks at the state.
        toolsUtilsDebug('The page changed during the turn:', error);
        return 'done' as const;
      }
    );
    const limit = new Promise<'limit'>((resolve) => {
      timer = setTimeout(() => resolve('limit'), TIMEOUTS.FRAME_SIGNAL_LIMIT);
    });
    const outcome = await Promise.race([evaluation, this.untilStopped, limit]);
    clearTimeout(timer);
    if (outcome === 'done' && drew && useFrames) {
      pagesWithFrames.add(page);
    }
    if (outcome === 'limit' && !pagesWithFrames.has(page)) {
      pagesWithoutFrames.add(page);
    }
  }
}

function frameOf(request: playwright.Request): playwright.Frame | undefined {
  try {
    return request.frame();
  } catch {
    // A request of a service worker has no frame.
    return;
  }
}

// Runs in the page.
function renderOpportunity(useFrames: boolean): Promise<void> {
  return new Promise<void>((resolve) => {
    const turn = () => {
      if (typeof MessageChannel === 'function') {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          resolve();
        };
        channel.port2.postMessage(0);
      } else {
        resolve();
      }
    };
    if (
      !useFrames ||
      document.hidden ||
      typeof requestAnimationFrame !== 'function'
    ) {
      turn();
      return;
    }
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        document.removeEventListener('visibilitychange', onVisibility);
        resolve();
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        finish();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    requestAnimationFrame(() => requestAnimationFrame(finish));
  });
}
export async function generateLocator(
  locator: playwright.Locator
): Promise<string> {
  try {
    // Playwright 1.61 removed the internal locator._resolveSelector(). The
    // public normalize() is the equivalent: it resolves an aria-ref locator to
    // a concrete, readable locator whose toString() is the generated code.
    const normalized = await locator.normalize();
    return normalized.toString();
  } catch (error) {
    toolsUtilsDebug('Locator generation failed:', error);
    // Code generation is for display only — never fail the action over it.
    // The action itself will surface a precise error if the element is gone.
    return locator.toString();
  }
}
export async function callOnPageNoTrace<T>(
  page: playwright.Page,
  callback: (p: playwright.Page) => Promise<T>
): Promise<T> {
  return await (
    page as unknown as {
      _wrapApiCall: <U>(
        fn: () => Promise<U>,
        opts: { internal: boolean }
      ) => Promise<U>;
    }
  )._wrapApiCall(() => callback(page), {
    internal: true,
  });
}
