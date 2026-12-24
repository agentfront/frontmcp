/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation), so the work of a streamed answer takes turns with other requests.
 */
import { describeStreamedAnswer } from './streamed-answer.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeStreamedAnswer('the browser async context');
