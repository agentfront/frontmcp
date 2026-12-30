/** A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser implementation). */
import { describeRaisedEventRequests } from './channel-raised-event.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeRaisedEventRequests('the browser async context', true);
