/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation): the readers of a published event are served one after another, within the publisher's turn.
 */
import { describeEventStreamRequests } from './event-stream.reader-request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeEventStreamRequests('the browser async context');
