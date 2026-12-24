/** A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser implementation). */
import { describeSharedServerRequests } from './shared-server.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeSharedServerRequests('the browser async context', ['create()', 'createDirect()', 'joinInstance()']);
