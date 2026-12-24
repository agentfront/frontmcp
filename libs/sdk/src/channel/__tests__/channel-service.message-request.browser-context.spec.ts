/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation), so a message that arrives while a request runs is handled after it.
 */
import { describeServiceMessageRequests } from './channel-service.message-request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeServiceMessageRequests('the browser async context');
