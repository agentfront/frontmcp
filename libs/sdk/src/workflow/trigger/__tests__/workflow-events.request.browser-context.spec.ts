/** A browser build without native `AsyncContext` runs one request at a time (`#async-context` → the browser implementation). */
import { describeWorkflowEventRequests } from './workflow-events.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../../utils/src/async-context/browser-async-context'));

describeWorkflowEventRequests('the browser async context');
