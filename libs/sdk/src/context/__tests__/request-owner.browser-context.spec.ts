/**
 * A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser
 * implementation).
 */
import { describeRequestOwner } from './request-owner.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeRequestOwner('the browser async context');
