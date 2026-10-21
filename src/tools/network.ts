import type * as playwright from 'playwright';
import { z } from 'zod';
import type { Context, NetworkConditions } from '../context.js';
import {
  filterNetworkRequests,
  type NetworkFilterOptions,
  type NetworkRequest,
} from '../utils/network-filter.js';
import { defineTabTool, defineTool } from './tool.js';

const networkFilterSchema = z.object({
  urlPatterns: z
    .array(z.string())
    .optional()
    .describe('URL patterns to filter (supports regex)'),
  excludeUrlPatterns: z
    .array(z.string())
    .optional()
    .describe('URL patterns to exclude (takes precedence)'),
  statusRanges: z
    .array(
      z.object({
        min: z.number().describe('Minimum status code'),
        max: z.number().describe('Maximum status code'),
      })
    )
    .optional()
    .describe('Status code ranges (e.g., [{min:200,max:299}])'),
  methods: z.array(z.string()).optional().describe('HTTP methods to filter'),
  maxRequests: z
    .number()
    .default(20)
    .describe('Max requests to return (default: 20)'),
  newestFirst: z
    .boolean()
    .default(true)
    .describe('Order by timestamp (default: newest first)'),
});

const requests = defineTabTool({
  capability: 'core',
  schema: {
    name: 'browser_network_requests',
    title: 'List network requests',
    description:
      'Returns network requests since loading the page with optional filtering',
    inputSchema: networkFilterSchema.partial(),
    type: 'readOnly',
  },
  handle: async (tab, params, response) => {
    try {
      const requestList = await Promise.resolve(tab.requests());
      const requestEntries = Array.from(requestList.entries());

      const filterOptions = buildFilterOptions(params);
      const result = processNetworkRequests(requestEntries, filterOptions);

      displayFilterSummary(
        response,
        filterOptions,
        result.filteredCount,
        result.totalCount
      );
      displayResults(response, result.filteredRequests, result.totalCount);
    } catch (error) {
      response.addResult(
        `Error retrieving network requests: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
});

function hasFilterOptions(options: NetworkFilterOptions): boolean {
  return !!(
    options.urlPatterns?.length ||
    options.excludeUrlPatterns?.length ||
    options.statusRanges?.length ||
    options.methods?.length ||
    (options.maxRequests && options.maxRequests !== 20)
  );
}

function applyFilters(
  requestList: [playwright.Request, playwright.Response | null][],
  options: NetworkFilterOptions
): [playwright.Request, playwright.Response | null][] {
  // Convert to NetworkRequest format and use existing filter utility
  const originals = new Map<
    NetworkRequest,
    [playwright.Request, playwright.Response | null]
  >();
  for (const entry of requestList) {
    const [request, response] = entry;
    originals.set(
      {
        url: request.url(),
        method: request.method(),
        status: response?.status(),
        statusText: response?.statusText() || '',
        headers: response?.headers() || {},
        timestamp: Date.now(),
        duration: undefined,
      },
      entry
    );
  }

  // The filter hands back the objects it was given, so match them by identity.
  // Matching on URL and method would also keep a second request to the same URL
  // that the filter dropped, such as a 500 next to a 200.
  const kept = new Set(filterNetworkRequests([...originals.keys()], options));

  // Map back to original format, in the original order
  return [...originals]
    .filter(([networkRequest]) => kept.has(networkRequest))
    .map(([, entry]) => entry);
}

function buildFilterOptions(
  params: Record<string, unknown>
): NetworkFilterOptions {
  return {
    urlPatterns: params.urlPatterns as string[] | undefined,
    excludeUrlPatterns: params.excludeUrlPatterns as string[] | undefined,
    statusRanges: params.statusRanges as
      | { min: number; max: number }[]
      | undefined,
    methods: params.methods as string[] | undefined,
    maxRequests: (params.maxRequests as number) ?? 20,
    newestFirst: (params.newestFirst as boolean | undefined) ?? true,
  };
}

function processNetworkRequests(
  requestEntries: [playwright.Request, playwright.Response | null][],
  filterOptions: NetworkFilterOptions
) {
  const totalCount = requestEntries.length;
  let filteredRequests = applyFilters(requestEntries, filterOptions);

  // Apply sorting for backward compatibility
  if (hasFilterOptions(filterOptions) && filterOptions.newestFirst === false) {
    filteredRequests = filteredRequests.slice().reverse();
  }

  // Apply max requests limit
  if (
    filterOptions.maxRequests &&
    filteredRequests.length > filterOptions.maxRequests
  ) {
    filteredRequests = filteredRequests.slice(0, filterOptions.maxRequests);
  }

  return {
    filteredRequests,
    filteredCount: filteredRequests.length,
    totalCount,
  };
}

function displayFilterSummary(
  response: { addResult: (message: string) => void },
  filterOptions: NetworkFilterOptions,
  filteredCount: number,
  totalCount: number
) {
  if (!hasFilterOptions(filterOptions)) {
    return;
  }

  response.addResult(
    `Filter Summary: ${filteredCount}/${totalCount} requests match criteria`
  );

  if (filterOptions.urlPatterns?.length) {
    response.addResult(
      `  URL patterns: ${filterOptions.urlPatterns.join(', ')}`
    );
  }
  if (filterOptions.excludeUrlPatterns?.length) {
    response.addResult(
      `  Exclude URL patterns: ${filterOptions.excludeUrlPatterns.join(', ')}`
    );
  }
  if (filterOptions.statusRanges?.length) {
    response.addResult(
      `  Status ranges: ${filterOptions.statusRanges.map((r) => `${r.min}-${r.max}`).join(', ')}`
    );
  }
  if (filterOptions.methods?.length) {
    response.addResult(`  Methods: ${filterOptions.methods.join(', ')}`);
  }
  if (filterOptions.maxRequests && filterOptions.maxRequests !== 20) {
    response.addResult(`  maxRequests: ${filterOptions.maxRequests}`);
  }
  response.addResult('');
}

function displayResults(
  response: { addResult: (message: string) => void },
  filteredRequests: [playwright.Request, playwright.Response | null][],
  totalCount: number
) {
  for (const [req, res] of filteredRequests) {
    response.addResult(renderRequest(req, res));
  }

  if (filteredRequests.length === 0 && totalCount > 0) {
    response.addResult('No requests match the specified filter criteria.');
  }
}

function renderRequest(
  request: playwright.Request,
  response: playwright.Response | null
) {
  const result: string[] = [];
  result.push(`[${request.method().toUpperCase()}] ${request.url()}`);
  if (response) {
    result.push(`=> [${response.status()}] ${response.statusText()}`);
  }
  return result.join(' ');
}

const networkState = defineTool({
  capability: 'network',
  schema: {
    name: 'browser_network_state_set',
    title: 'Set network state',
    description: 'Toggle the browser between online and offline',
    inputSchema: z.object({
      state: z.enum(['online', 'offline']).describe('Network state to apply'),
    }),
    type: 'destructive',
  },
  handle: async (context, params, response) => {
    const offline = params.state === 'offline';
    await context.setOffline(offline);
    response.addResult(`Network state set to ${params.state}`);
    response.addCode(`await page.context().setOffline(${offline});`);
  },
});

const cacheSet = defineTool({
  capability: 'network',
  // CDP Network.setCacheDisabled has no Firefox/WebKit equivalent.
  chromiumOnly: true,
  schema: {
    name: 'browser_cache_set',
    title: 'Toggle HTTP cache',
    description:
      'Enable or disable the browser HTTP cache, like DevTools "Disable cache". ' +
      'The cache is off unless the server was started with --enable-cache or ' +
      'network.cacheEnabled, so pass enabled: true to opt into caching until you ' +
      'toggle it back or reset. Chromium-only (Chrome/Edge) — uses CDP; not registered ' +
      'on Firefox/WebKit. Applies to all tabs and persists across navigations and ' +
      'new tabs. Safe to combine with browser_network_state_set offline unless a ' +
      'throttle is also active, since throttling owns the same CDP network ' +
      'emulation. Use browser_network_reset to go back to the session default.',
    inputSchema: z.object({
      enabled: z
        .boolean()
        .describe(
          'true: normal caching. false: disable the cache so every request hits the network.'
        ),
    }),
    type: 'destructive',
  },
  handle: async (context, params, response) => {
    await context.setCacheEnabled(params.enabled);
    response.addResult(`HTTP cache ${params.enabled ? 'enabled' : 'disabled'}`);
    response.addCode(
      `// CDP Network.setCacheDisabled { cacheDisabled: ${!params.enabled} }`
    );
  },
});

// Approximate throttling profiles (bytes/sec, ms), matching the de-facto
// Puppeteer/DevTools "Slow 3G" / "Fast 3G" values; 4G entries are reasonable
// approximations. Bandwidth is bytes/sec; latency is added round-trip ms.
const THROTTLE_PRESETS = {
  'slow-3g': {
    downloadThroughput: 50_000,
    uploadThroughput: 50_000,
    latency: 2000,
  },
  'fast-3g': {
    downloadThroughput: 180_000,
    uploadThroughput: 84_375,
    latency: 563,
  },
  'slow-4g': {
    downloadThroughput: 500_000,
    uploadThroughput: 375_000,
    latency: 60,
  },
  'fast-4g': {
    downloadThroughput: 2_500_000,
    uploadThroughput: 1_250_000,
    latency: 20,
  },
} as const;

const THROTTLE_PRESET_NAMES = [
  'none',
  'slow-3g',
  'fast-3g',
  'slow-4g',
  'fast-4g',
] as const;

function kbpsToBytesPerSec(kbps: number): number {
  return Math.round((kbps * 1000) / 8);
}

function resolveThrottle(params: {
  preset?: (typeof THROTTLE_PRESET_NAMES)[number];
  downloadKbps?: number;
  uploadKbps?: number;
  latencyMs?: number;
}): { conditions: NetworkConditions | undefined; label: string } {
  if (params.preset === 'none') {
    return { conditions: undefined, label: 'cleared (no throttling)' };
  }
  if (params.preset) {
    return {
      conditions: THROTTLE_PRESETS[params.preset],
      label: params.preset,
    };
  }
  const hasCustom =
    params.downloadKbps !== undefined ||
    params.uploadKbps !== undefined ||
    params.latencyMs !== undefined;
  if (!hasCustom) {
    throw new Error(
      'Specify a preset or at least one of downloadKbps / uploadKbps / latencyMs.'
    );
  }
  return {
    conditions: {
      downloadThroughput:
        params.downloadKbps === undefined
          ? -1
          : kbpsToBytesPerSec(params.downloadKbps),
      uploadThroughput:
        params.uploadKbps === undefined
          ? -1
          : kbpsToBytesPerSec(params.uploadKbps),
      latency: params.latencyMs ?? 0,
    },
    label: `${params.downloadKbps ?? 'unlimited'} kbps down / ${params.uploadKbps ?? 'unlimited'} kbps up / ${params.latencyMs ?? 0}ms`,
  };
}

const throttle = defineTool({
  capability: 'network',
  // CDP Network.emulateNetworkConditions has no Firefox/WebKit equivalent.
  chromiumOnly: true,
  schema: {
    name: 'browser_throttle',
    title: 'Throttle network',
    description:
      'Emulate slow/limited network via CDP (bandwidth + latency). ' +
      'Chromium-only (Chrome/Edge); not registered on Firefox/WebKit. ' +
      'Pass a preset (use "none" to clear) OR custom downloadKbps/uploadKbps/latencyMs. ' +
      'Applies to all tabs and persists across navigations and new tabs. ' +
      'Do not combine with browser_network_state_set offline: throttling owns the ' +
      'same CDP network emulation, so the next navigation puts the page back ' +
      'online. Clear the throttle first, or use browser_network_reset.',
    inputSchema: z.object({
      preset: z
        .enum(THROTTLE_PRESET_NAMES)
        .optional()
        .describe(
          'Profile: "none" clears throttling; otherwise an approximate mobile profile. Ignores custom fields when set.'
        ),
      downloadKbps: z
        .number()
        .positive()
        .optional()
        .describe('Custom download cap in kilobits/sec (omit for unlimited)'),
      uploadKbps: z
        .number()
        .positive()
        .optional()
        .describe('Custom upload cap in kilobits/sec (omit for unlimited)'),
      latencyMs: z
        .number()
        .nonnegative()
        .optional()
        .describe('Custom added latency in milliseconds'),
    }),
    type: 'destructive',
  },
  handle: async (context, params, response) => {
    const { conditions, label } = resolveThrottle(params);
    await context.setNetworkConditions(conditions);
    response.addResult(`Network throttling: ${label}`);
    response.addCode(
      `// CDP Network.emulateNetworkConditions ${JSON.stringify(conditions ?? { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })}`
    );
  },
});

/** Say what the reset actually did, which depends on how much of the network the
 *  browser lets us control. */
function resetSummary(context: Context, applied: boolean): string {
  const cache = context.isCacheEnabled() ? 'enabled' : 'disabled';
  switch (context.cacheControl()) {
    case 'none':
      return (
        'Network reset: routes removed and back online. This browser offers no ' +
        'HTTP cache or throttle control, so neither was touched.'
      );
    case 'headers':
      return (
        'Network reset: routes removed and back online. On this browser the HTTP ' +
        'cache is governed by the no-cache request headers set when the context ' +
        'was created, which a reset does not change.'
      );
    default:
      return applied
        ? `Network reset: routes removed, cache ${cache}, throttling cleared, online.`
        : `Network reset: routes removed and back online, but this browser connection refused the CDP call that sets the cache (${cache}) and clears throttling.`;
  }
}

const networkReset = defineTool({
  capability: 'network',
  schema: {
    name: 'browser_network_reset',
    title: 'Reset network customizations',
    description:
      'Clear all network customizations in one call: remove every route, go back ' +
      'online, and on Chromium restore the configured HTTP cache default ' +
      '(disabled unless --enable-cache) and clear throttling. Useful because ' +
      'routes, cache, throttle and offline otherwise persist across navigations.',
    inputSchema: z.object({}),
    type: 'destructive',
  },
  handle: async (context, _params, response) => {
    const applied = await context.resetNetwork();
    response.addResult(resetSummary(context, applied));
  },
});

export default [requests, networkState, cacheSet, throttle, networkReset];
