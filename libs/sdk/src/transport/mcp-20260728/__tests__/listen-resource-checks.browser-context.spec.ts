/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation): the request checks the resources it names in its own turn, and each later update waits for a turn.
 */
import { describeListenedResources } from './listen-resource-checks.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../../utils/src/async-context/browser-async-context'));

describeListenedResources('the browser async context');
