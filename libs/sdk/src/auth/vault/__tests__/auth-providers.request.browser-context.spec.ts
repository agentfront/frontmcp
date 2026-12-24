/** A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser implementation). */
import { describeCredentialRequests } from './auth-providers.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../../utils/src/async-context/browser-async-context'));

describeCredentialRequests('the browser async context');
