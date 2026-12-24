/** A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser implementation). */
import { describeWebMcpRequests } from './webmcp.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../libs/utils/src/async-context/browser-async-context'));

describeWebMcpRequests('the browser async context');
