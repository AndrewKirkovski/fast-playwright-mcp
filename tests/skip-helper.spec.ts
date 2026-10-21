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
 * The helper that decides when a Firefox or WebKit test may skip. Skipping on
 * any error would show a broken setup as a green, skipped run, so everything
 * except a missing browser has to fail the test.
 */

import { expect, test } from '@playwright/test';
import { skipWhenBrowserNotInstalled } from './test-helpers.js';

const NAVIGATION_FAILED = /ERR_FAILED/;
const LAUNCH_FAILED = /Browser closed unexpectedly/;

const failure = (text: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text }],
});

test('a successful response is left alone', () => {
  expect(() =>
    skipWhenBrowserNotInstalled({ content: [{ type: 'text', text: 'ok' }] })
  ).not.toThrow();
});

test('an error that is not a missing browser fails the test', () => {
  expect(() =>
    skipWhenBrowserNotInstalled(failure('Error: page.goto: net::ERR_FAILED'))
  ).toThrow(NAVIGATION_FAILED);
});

test('a setup error that mentions the browser is still a failure', () => {
  // Only the missing-executable message may skip; a launch that dies for any
  // other reason is exactly what the test exists to catch.
  expect(() =>
    skipWhenBrowserNotInstalled(
      failure('browserType.launch: Browser closed unexpectedly')
    )
  ).toThrow(LAUNCH_FAILED);
});
