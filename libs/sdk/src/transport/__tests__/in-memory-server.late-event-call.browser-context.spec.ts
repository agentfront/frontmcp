/** A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser implementation). */
import { describeLateEventCall } from './in-memory-server.late-event-call.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeLateEventCall('the browser async context');
