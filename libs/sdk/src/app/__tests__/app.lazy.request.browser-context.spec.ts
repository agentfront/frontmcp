/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation): the call that loads the app holds the turn while it waits for it.
 */
import { describeLazyAppRequest } from './app.lazy.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeLazyAppRequest('the browser async context');
