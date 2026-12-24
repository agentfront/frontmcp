/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation), and has no timer to deliver on: a publish serves its webhook subscriptions one after another.
 */
import { describeWebhookOwnerRequests } from './event-webhook.owner-request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const browser = { ...actual.getRuntimeContext(), runtime: 'browser', deployment: 'browser' };
  return { ...actual, getRuntimeContext: () => browser };
});

describeWebhookOwnerRequests('the browser async context');
