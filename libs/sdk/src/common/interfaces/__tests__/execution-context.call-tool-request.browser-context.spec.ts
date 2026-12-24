/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation), so a call that runs in another request than the running one waits for its turn.
 */
import { describeCallToolRequest } from './execution-context.call-tool-request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../../utils/src/async-context/browser-async-context'));

describeCallToolRequest('the browser async context');
