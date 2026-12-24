/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation), so a view waits for its turn.
 */
import { describeLiveRouteRequests } from './sse-route.reader-request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeLiveRouteRequests('the browser async context');
