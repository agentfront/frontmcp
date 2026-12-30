/**
 * A browser build without native AsyncContext runs one request at a time (`#async-context` → `browser-async-context.ts`).
 * `this.elicit()` must ask the question inside the request's turn and step aside only while it waits for the answer.
 */
import { describeInMemoryElicitation } from './in-memory-elicitation.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeInMemoryElicitation('the browser async context');
