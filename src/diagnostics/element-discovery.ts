/**
 * Element discovery for finding alternative elements
 */

import type * as playwright from 'playwright';
import { elementDiscoveryDebug } from '../utils/log.js';
import { DiagnosticBase } from './common/diagnostic-base.js';
import { safeDispose } from './common/error-enrichment-utils.js';
import { SmartHandleBatch } from './smart-handle.js';

export interface SearchCriteria {
  text?: string;
  role?: string;
  tagName?: string;
  attributes?: Record<string, string>;
}

export interface AlternativeElement {
  selector: string;
  confidence: number;
  reason: string;
  element?: playwright.ElementHandle;
  elementId?: string; // Resource ID for tracking
  /** Name of the frame that holds the element. Not set for the top document. */
  frame?: string;
}

export interface ElementDiscoveryOptions {
  originalSelector: string;
  searchCriteria: SearchCriteria;
  maxResults?: number;
  /** Also search the child frames when true. The top document keeps priority. */
  diveInIframes?: boolean;
}

/** Child frames beyond this number are not searched. */
const MAX_SEARCHED_FRAMES = 20;

export class ElementDiscovery extends DiagnosticBase {
  private readonly smartHandleBatch: SmartHandleBatch;
  private readonly maxBatchSize = 100; // Limit for large searches
  // The frame that the running search looks in. The top document when not set.
  private searchRoot: playwright.Page | playwright.Frame | null = null;

  constructor(page: playwright.Page | null) {
    super(page, 'ElementDiscovery');
    this.smartHandleBatch = new SmartHandleBatch();
  }

  protected async performDispose(): Promise<void> {
    await safeDispose(this.smartHandleBatch, 'SmartHandleBatch', 'dispose');
  }

  /**
   * Safely dispose an element with enhanced error handling
   * Uses common error enrichment utilities
   */
  private async safeDispose(
    element: playwright.ElementHandle,
    operation: string
  ): Promise<void> {
    await safeDispose(element, 'ElementHandle', operation);
  }

  /**
   * Public interface for safe disposal - used by tests and external components
   */
  async safeDisposePublic(
    element: playwright.ElementHandle | { dispose(): Promise<void> },
    operation: string
  ): Promise<void> {
    if ('dispose' in element) {
      await safeDispose(
        element as { dispose(): Promise<void> },
        'Element',
        operation
      );
    } else {
      await safeDispose(element, 'ElementHandle', operation);
    }
  }

  async findAlternativeElements(
    options: ElementDiscoveryOptions
  ): Promise<AlternativeElement[]> {
    const page = this.getPage();
    const { searchCriteria, maxResults = 10 } = options;

    // Apply batch size limit for large searches
    const effectiveMaxResults = Math.min(maxResults, this.maxBatchSize);

    try {
      const alternatives = await this.searchRoots(
        page,
        searchCriteria,
        effectiveMaxResults,
        options.diveInIframes === true
      );

      // Remove duplicates and sort by confidence
      const uniqueAlternatives = this.deduplicateAndSort(alternatives);

      // Limit results
      return uniqueAlternatives.slice(0, effectiveMaxResults);
    } catch (error) {
      // Search failed - ensure cleanup on error
      await safeDispose(
        this.smartHandleBatch,
        'SmartHandleBatch',
        'findAlternativeElements'
      );
      throw error;
    } finally {
      this.searchRoot = null;
    }
  }

  /**
   * Search the top document, then each child frame when asked. The top document
   * comes first, so its matches win ties in the sort.
   */
  private async searchRoots(
    page: playwright.Page,
    searchCriteria: SearchCriteria,
    maxResults: number,
    diveInIframes: boolean
  ): Promise<AlternativeElement[]> {
    const alternatives: AlternativeElement[] = [];
    const frames = diveInIframes
      ? page
          .frames()
          .filter((frame) => frame !== page.mainFrame())
          .slice(0, MAX_SEARCHED_FRAMES)
      : [];

    this.searchRoot = page;
    alternatives.push(
      ...(await this.searchCurrentRoot(searchCriteria, maxResults))
    );

    // The frames share one search state, so they run one after the other.
    await frames.reduce(async (previous, frame) => {
      await previous;
      this.searchRoot = frame;
      try {
        const found = await this.searchCurrentRoot(searchCriteria, maxResults);
        if (found.length > 0) {
          const label = await this.describeFrame(frame);
          for (const alt of found) {
            alt.frame = label;
            alt.reason = `${alt.reason}, in frame ${label}`;
          }
          alternatives.push(...found);
        }
      } catch (frameError) {
        // A frame that detaches during the search must not stop the others.
        elementDiscoveryDebug('Frame search failed:', frameError);
      }
    }, Promise.resolve());
    return alternatives;
  }

  private async searchCurrentRoot(
    searchCriteria: SearchCriteria,
    maxResults: number
  ): Promise<AlternativeElement[]> {
    const alternatives: AlternativeElement[] = [];

    // Search by text content
    if (searchCriteria.text) {
      alternatives.push(
        ...(await this.findByText(searchCriteria.text, maxResults))
      );
    }

    // Search by ARIA role
    if (searchCriteria.role) {
      alternatives.push(
        ...(await this.findByRole(searchCriteria.role, maxResults))
      );
    }

    // Search by tag name
    if (searchCriteria.tagName) {
      alternatives.push(
        ...(await this.findByTagName(searchCriteria.tagName, maxResults))
      );
    }

    // Search by attributes
    if (searchCriteria.attributes) {
      alternatives.push(
        ...(await this.findByAttributes(searchCriteria.attributes, maxResults))
      );
    }
    return alternatives;
  }

  /** The frame or page that the running search looks in. */
  private root(): playwright.Page | playwright.Frame {
    return this.searchRoot ?? this.getPage();
  }

  /** A short quoted name of a frame: its name, id or title, else its URL. */
  private async describeFrame(frame: playwright.Frame): Promise<string> {
    let name = frame.name();
    if (!name) {
      try {
        const owner = await frame.frameElement();
        name =
          (await owner.getAttribute('name')) ??
          (await owner.getAttribute('id')) ??
          (await owner.getAttribute('title')) ??
          '';
        await owner.dispose();
      } catch {
        name = '';
      }
    }
    return JSON.stringify(name || frame.url());
  }

  private async findByText(
    text: string,
    maxResults: number
  ): Promise<AlternativeElement[]> {
    const page = this.root();
    const strategies = this.getTextSearchStrategies(text);
    const alternatives: AlternativeElement[] = [];

    await this.processTextSearchStrategies(
      page,
      strategies,
      text,
      alternatives,
      maxResults
    );
    return alternatives;
  }

  private async processTextSearchStrategies(
    page: playwright.Page | playwright.Frame,
    strategies: string[],
    text: string,
    alternatives: AlternativeElement[],
    maxResults: number
  ): Promise<void> {
    let totalFound = 0;

    const processStrategiesSequentially = async (
      index: number
    ): Promise<void> => {
      if (index >= strategies.length || totalFound >= maxResults) {
        return;
      }

      const selector = strategies[index];
      totalFound = await this.processTextStrategy(
        page,
        selector,
        text,
        alternatives,
        totalFound,
        maxResults
      );

      await processStrategiesSequentially(index + 1);
    };

    await processStrategiesSequentially(0);
  }

  private getTextSearchStrategies(text: string): string[] {
    return [
      `text=${text}`,
      `text*=${text}`,
      `[value="${text}"]`,
      `[placeholder="${text}"]`,
      `[aria-label="${text}"]`,
    ];
  }

  private async processTextStrategy(
    page: playwright.Page | playwright.Frame,
    selector: string,
    text: string,
    alternatives: AlternativeElement[],
    totalFound: number,
    maxResults: number
  ): Promise<number> {
    try {
      const elements = await page.$$(selector);
      return await this.processTextElements(
        elements,
        text,
        alternatives,
        totalFound,
        maxResults
      );
    } catch {
      // Strategy failed for selector - continue with next strategy
      return totalFound;
    }
  }

  private async processTextElements(
    elements: playwright.ElementHandle[],
    text: string,
    alternatives: AlternativeElement[],
    totalFound: number,
    maxResults: number
  ): Promise<number> {
    // Use reduce for sequential processing without await-in-loop warning
    const result = await elements.reduce(async (previousPromise, element) => {
      const currentFound = await previousPromise;

      if (currentFound >= maxResults) {
        await this.safeDispose(element, `findByText-excess-${currentFound}`);
        return currentFound;
      }

      const elementProcessed = await this.processTextElement(
        element,
        text,
        alternatives,
        currentFound
      );

      return elementProcessed ? currentFound + 1 : currentFound;
    }, Promise.resolve(totalFound));

    return result;
  }

  private async processTextElement(
    element: playwright.ElementHandle,
    text: string,
    alternatives: AlternativeElement[],
    totalFound: number
  ): Promise<boolean> {
    try {
      const elementText = await this.extractElementText(element);
      const confidence = this.calculateTextSimilarity(text, elementText);

      return await this.handleTextMatchResult(
        element,
        elementText,
        confidence,
        alternatives,
        totalFound
      );
    } catch (elementError) {
      elementDiscoveryDebug('Element processing failed:', elementError);
      await this.safeDispose(element, `findByText-element-${totalFound}`);
      return false;
    }
  }

  private async extractElementText(
    element: playwright.ElementHandle
  ): Promise<string> {
    const [textContent, value, placeholder, ariaLabel] = await Promise.all([
      element.textContent().then((content) => content ?? ''),
      element.getAttribute('value').then((attr) => attr ?? ''),
      element.getAttribute('placeholder').then((attr) => attr ?? ''),
      element.getAttribute('aria-label').then((attr) => attr ?? ''),
    ]);

    return [textContent, value, placeholder, ariaLabel].join(' ').trim();
  }

  private async handleTextMatchResult(
    element: playwright.ElementHandle,
    elementText: string,
    confidence: number,
    alternatives: AlternativeElement[],
    totalFound: number
  ): Promise<boolean> {
    if (confidence > 0.3) {
      const smartElement = this.smartHandleBatch.add(element);
      alternatives.push({
        selector: await this.generateSelector(element),
        confidence,
        reason: `text match: "${elementText.substring(0, 50).trim()}"`,
        element: smartElement,
        elementId: `text_${totalFound}`,
      });
      return true;
    }

    await this.safeDispose(element, `findByText-threshold-${totalFound}`);
    return false;
  }

  private async findByRole(
    role: string,
    maxResults: number
  ): Promise<AlternativeElement[]> {
    const page = this.root();
    const alternatives: AlternativeElement[] = [];

    try {
      // Use Playwright's getByRole which resolves both explicit role="..."
      // attributes and implicit ARIA roles per the WAI-ARIA spec (e.g. <h1> →
      // heading, <button> → button, <a href> → link). Replaces a previous
      // `[role="${role}"]` attribute lookup plus a hardcoded 5-role fallback
      // mapping which silently missed most implicit roles (heading, paragraph,
      // separator, generic, img, list, navigation, etc.).
      const locator = page.getByRole(
        role as Parameters<typeof page.getByRole>[0]
      );
      const elements = await locator.elementHandles();

      await elements.reduce(async (previousPromise, element) => {
        const currentFound = await previousPromise;

        if (currentFound >= maxResults) {
          await this.safeDispose(element, `findByRole-excess-${currentFound}`);
          return currentFound;
        }

        try {
          const smartElement = this.smartHandleBatch.add(element);
          alternatives.push({
            selector: await this.generateSelector(element),
            confidence: 0.7,
            reason: `role match: "${role}"`,
            element: smartElement,
            elementId: `role_${currentFound}`,
          });
          return currentFound + 1;
        } catch (elementError) {
          elementDiscoveryDebug(
            'Element role processing failed:',
            elementError
          );
          await this.safeDispose(element, `findByRole-element-${currentFound}`);
          return currentFound;
        }
      }, Promise.resolve(0));
    } catch {
      // Role search failed - continue with next search strategy
    }

    return alternatives;
  }

  private async findByTagName(
    tagName: string,
    maxResults: number
  ): Promise<AlternativeElement[]> {
    const page = this.root();
    const alternatives: AlternativeElement[] = [];

    try {
      const elements = await page.$$(tagName);

      // Use reduce for sequential processing
      await elements.reduce(async (previousPromise, element) => {
        const currentFound = await previousPromise;

        if (currentFound >= maxResults) {
          await this.safeDispose(
            element,
            `findByTagName-excess-${currentFound}`
          );
          return currentFound;
        }

        try {
          const confidence = 0.5; // Base confidence for tag name match

          // Wrap element in smart handle
          const smartElement = this.smartHandleBatch.add(element);

          alternatives.push({
            selector: await this.generateSelector(element),
            confidence,
            reason: `tag name match: "${tagName}"`,
            element: smartElement,
            elementId: `tag_${currentFound}`,
          });
          return currentFound + 1;
        } catch (elementError) {
          elementDiscoveryDebug('Element tag processing failed:', elementError);
          await this.safeDispose(
            element,
            `findByTagName-element-${currentFound}`
          );
          return currentFound;
        }
      }, Promise.resolve(0));
    } catch {
      // Tag name search failed - continue with next search strategy
    }

    return alternatives;
  }

  private async findByAttributes(
    attributes: Record<string, string>,
    maxResults: number
  ): Promise<AlternativeElement[]> {
    const alternatives: AlternativeElement[] = [];

    await this.processAttributeEntries(
      Object.entries(attributes),
      alternatives,
      maxResults
    );

    return alternatives;
  }

  private async processAttributeEntries(
    attributeEntries: [string, string][],
    alternatives: AlternativeElement[],
    maxResults: number
  ): Promise<void> {
    let totalFound = 0;

    const processEntriesSequentially = async (index: number): Promise<void> => {
      if (index >= attributeEntries.length || totalFound >= maxResults) {
        return;
      }

      const [attrName, attrValue] = attributeEntries[index];
      totalFound = await this.processAttributeEntry(
        attrName,
        attrValue,
        alternatives,
        totalFound,
        maxResults
      );

      await processEntriesSequentially(index + 1);
    };

    await processEntriesSequentially(0);
  }

  private async processAttributeEntry(
    attrName: string,
    attrValue: string,
    alternatives: AlternativeElement[],
    totalFound: number,
    maxResults: number
  ): Promise<number> {
    const page = this.root();

    try {
      const elements = await page.$$(`[${attrName}="${attrValue}"]`);
      return await this.processAttributeElements(
        elements,
        attrName,
        attrValue,
        alternatives,
        totalFound,
        maxResults
      );
    } catch {
      // Attribute search failed - continue with next search strategy
      return totalFound;
    }
  }

  private async processAttributeElements(
    elements: playwright.ElementHandle[],
    attrName: string,
    attrValue: string,
    alternatives: AlternativeElement[],
    totalFound: number,
    maxResults: number
  ): Promise<number> {
    let currentFound = totalFound;

    const processElementsSequentially = async (
      index: number
    ): Promise<void> => {
      if (index >= elements.length) {
        return;
      }

      const element = elements[index];
      if (currentFound >= maxResults) {
        await this.safeDispose(
          element,
          `findByAttributes-excess-${currentFound}`
        );
        return processElementsSequentially(index + 1);
      }

      const processResult = await this.processAttributeElement(
        element,
        attrName,
        attrValue,
        alternatives,
        currentFound
      );

      if (processResult) {
        currentFound++;
      }

      await processElementsSequentially(index + 1);
    };

    await processElementsSequentially(0);
    return currentFound;
  }

  private async processAttributeElement(
    element: playwright.ElementHandle,
    attrName: string,
    attrValue: string,
    alternatives: AlternativeElement[],
    currentFound: number
  ): Promise<boolean> {
    try {
      const smartElement = this.smartHandleBatch.add(element);

      alternatives.push({
        selector: await this.generateSelector(element),
        confidence: 0.9,
        reason: `attribute match: ${attrName}="${attrValue}"`,
        element: smartElement,
        elementId: `attr_${currentFound}`,
      });

      return true;
    } catch (elementError) {
      elementDiscoveryDebug(
        'Element attribute processing failed:',
        elementError
      );
      await this.safeDispose(
        element,
        `findByAttributes-element-${currentFound}`
      );
      return false;
    }
  }

  private async generateSelector(
    element: playwright.ElementHandle
  ): Promise<string> {
    return await element.evaluate((el) => {
      // Helper functions to reduce complexity
      const isUnique = (selector: string): boolean => {
        try {
          return document.querySelectorAll(selector).length === 1;
        } catch {
          // Invalid selector (e.g. unescaped special chars) — treat as not unique
          return false;
        }
      };

      const getClasses = (elem: Element): string => {
        // SVG etc. have SVGAnimatedString for className; coerce via classList.
        const list = Array.from(elem.classList);
        if (list.length === 0) {
          return '';
        }
        // Escape each class individually so Tailwind classes containing
        // `:`, `[`, `]`, `.`, `/` (e.g. `hover:text-primary`, `text-[13px]`,
        // `p-2.5`, `w-1/2`) produce a valid CSS selector.
        return `.${list.map((c) => CSS.escape(c)).join('.')}`;
      };

      const tryIdSelector = (elem: Element, elemTag: string): string | null => {
        if (!elem.id) {
          return null;
        }
        const selector = `${elemTag}#${elem.id}`;
        return isUnique(selector) ? selector : null;
      };

      const tryDataAttributes = (
        elem: Element,
        elemTag: string
      ): string | null => {
        const dataAttrs = Array.from(elem.attributes)
          .filter((attr) => attr.name.startsWith('data-'))
          .map((attr) => `[${attr.name}="${attr.value}"]`)
          .join('');
        if (!dataAttrs) {
          return null;
        }
        const selector = `${elemTag}${dataAttrs}`;
        return isUnique(selector) ? selector : null;
      };

      const tryMeaningfulAttributes = (
        elem: Element,
        elemTag: string
      ): string | null => {
        const attrs = [
          'name',
          'type',
          'aria-label',
          'placeholder',
          'value',
          'role',
        ];
        for (const attrName of attrs) {
          const attrValue = elem.getAttribute(attrName);
          if (attrValue) {
            const selector = `${elemTag}[${attrName}="${attrValue}"]`;
            if (isUnique(selector)) {
              return selector;
            }
          }
        }
        return null;
      };

      const tryClassSelector = (
        elem: Element,
        elemTag: string
      ): string | null => {
        const classes = getClasses(elem);
        if (!classes) {
          return null;
        }
        const selector = `${elemTag}${classes}`;
        return isUnique(selector) ? selector : null;
      };

      const tryParentContext = (
        elem: Element,
        elemTag: string
      ): string | null => {
        const parent = elem.parentElement;
        if (!parent) {
          return null;
        }

        const parentSelector = buildParentSelector(parent);
        const selector = `${parentSelector} ${elemTag}`;
        return isUnique(selector) ? selector : null;
      };

      const buildParentSelector = (parent: Element): string => {
        const tag = parent.tagName.toLowerCase();
        const id = parent.id ? `#${parent.id}` : '';
        const classes = getClasses(parent);
        return `${tag}${id}${classes}`;
      };

      const tryNthOfType = (
        elem: Element,
        elemTag: string,
        siblings: Element[],
        parentSelector: string,
        elemClasses: string
      ): string | null => {
        const sameTagSiblings = siblings.filter(
          (s) => s.tagName.toLowerCase() === elemTag
        );
        if (sameTagSiblings.length > 1) {
          const tagIndex = sameTagSiblings.indexOf(elem) + 1;
          const selector = `${parentSelector} > ${elemTag}${elemClasses}:nth-of-type(${tagIndex})`;
          if (isUnique(selector)) {
            return selector;
          }
        }
        return null;
      };

      const tryGrandparentContext = (
        parent: Element,
        parentTag: string,
        elemTag: string,
        index: number
      ): string | null => {
        const grandParent = parent.parentElement;
        if (!grandParent) {
          return null;
        }

        const gpSelector = buildParentSelector(grandParent);
        const parentIndex =
          Array.from(grandParent.children)
            .filter((c) => c.tagName.toLowerCase() === parentTag)
            .indexOf(parent) + 1;

        const selector = `${gpSelector} ${parentTag}:nth-of-type(${parentIndex}) > ${elemTag}:nth-child(${index})`;
        return isUnique(selector) ? selector : null;
      };

      const tryNthSelectors = (
        elem: Element,
        elemTag: string
      ): string | null => {
        const parent = elem.parentElement;
        if (!parent) {
          return null;
        }

        const siblings = Array.from(parent.children);
        const index = siblings.indexOf(elem) + 1;
        const parentSelector = buildParentSelector(parent);
        const elemClasses = getClasses(elem);

        // Try nth-of-type first
        const nthOfTypeResult = tryNthOfType(
          elem,
          elemTag,
          siblings,
          parentSelector,
          elemClasses
        );
        if (nthOfTypeResult) {
          return nthOfTypeResult;
        }

        // Try nth-child
        const nthChildSelector = `${parentSelector} > ${elemTag}${elemClasses}:nth-child(${index})`;
        if (isUnique(nthChildSelector)) {
          return nthChildSelector;
        }

        // Try grandparent context
        const parentTag = parent.tagName.toLowerCase();
        const gpResult = tryGrandparentContext(
          parent,
          parentTag,
          elemTag,
          index
        );
        if (gpResult) {
          return gpResult;
        }

        return nthChildSelector; // Return even if not unique
      };

      // Main logic
      if (!(el instanceof Element)) {
        return 'unknown';
      }

      const tag = el.tagName.toLowerCase();

      // Try strategies in order
      const strategies = [
        () => tryIdSelector(el, tag),
        () => tryDataAttributes(el, tag),
        () => tryMeaningfulAttributes(el, tag),
        () => tryClassSelector(el, tag),
        () => tryParentContext(el, tag),
        () => tryNthSelectors(el, tag),
      ];

      for (const strategy of strategies) {
        try {
          const result = strategy();
          if (result) {
            return result;
          }
        } catch {
          // Strategy threw (e.g. invalid selector in downstream helper) —
          // fall through and try the next one rather than aborting.
        }
      }

      return tag; // Final fallback
    });
  }

  private calculateTextSimilarity(target: string, candidate: string): number {
    const targetLower = target.toLowerCase().trim();
    const candidateLower = candidate.toLowerCase().trim();

    if (targetLower === candidateLower) {
      return 1.0;
    }
    if (candidateLower.includes(targetLower)) {
      return 0.8;
    }
    if (targetLower.includes(candidateLower)) {
      return 0.6;
    }

    // Simple Levenshtein distance-based similarity
    const distance = this.levenshteinDistance(targetLower, candidateLower);
    const maxLen = Math.max(targetLower.length, candidateLower.length);
    return 1 - distance / maxLen;
  }

  private levenshteinDistance(a: string, b: string): number {
    if (a.length === 0) {
      return b.length;
    }
    if (b.length === 0) {
      return a.length;
    }

    const matrix = new Array(b.length + 1)
      .fill(null)
      .map(() => new Array(a.length + 1).fill(null));

    for (let i = 0; i <= a.length; i++) {
      matrix[0][i] = i;
    }

    for (let j = 0; j <= b.length; j++) {
      matrix[j][0] = j;
    }

    for (let j = 1; j <= b.length; j++) {
      for (let i = 1; i <= a.length; i++) {
        const indicator = a[i - 1] === b[j - 1] ? 0 : 1;
        matrix[j][i] = Math.min(
          matrix[j][i - 1] + 1,
          matrix[j - 1][i] + 1,
          matrix[j - 1][i - 1] + indicator
        );
      }
    }

    return matrix[b.length][a.length];
  }

  private deduplicateAndSort(
    alternatives: AlternativeElement[]
  ): AlternativeElement[] {
    const seen = new Set<string>();
    const unique: AlternativeElement[] = [];

    for (const alt of alternatives) {
      // The same selector in two frames names two elements.
      const key = `${alt.frame ?? ''}\u0000${alt.selector}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(alt);
      }
    }

    // Sort by confidence descending
    return unique.sort((a, b) => b.confidence - a.confidence);
  }

  /**
   * Get statistics about current memory usage
   */
  getMemoryStats(): {
    activeHandles: number;
    isDisposed: boolean;
    maxBatchSize: number;
  } {
    return {
      activeHandles: this.smartHandleBatch.getActiveCount(),
      isDisposed: this.disposed,
      maxBatchSize: this.maxBatchSize,
    };
  }
}
