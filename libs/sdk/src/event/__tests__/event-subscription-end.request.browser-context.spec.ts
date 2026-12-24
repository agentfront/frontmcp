/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation), and has no timer to look for ends on: a sweep takes its turn after the request that found it due.
 */
import { describeSubscriptionEndRequests } from './event-subscription-end.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const browser = { ...actual.getRuntimeContext(), runtime: 'browser', deployment: 'browser' };
  return { ...actual, getRuntimeContext: () => browser };
});

describeSubscriptionEndRequests('the browser async context');
