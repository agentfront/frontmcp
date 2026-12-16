// The Express host of @frontmcp/host-express on Express 5, the workspace's own, passes the host conformance cases.
import { ExpressHostAdapter } from '@frontmcp/host-express';

import { describeHostConformance } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

quietServerLogs();

it('runs the Express host on Express 5', () => {
  expect((jest.requireActual('express') as { query?: unknown }).query).toBeUndefined();
});

describeHostConformance('the Express host on Express 5', { host: (options) => new ExpressHostAdapter(options) });
