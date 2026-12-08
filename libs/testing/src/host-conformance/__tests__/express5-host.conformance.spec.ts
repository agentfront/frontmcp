// The Express host of @frontmcp/host-express on Express 5 passes the host conformance cases.
import * as path from 'node:path';

import { ExpressHostAdapter } from '@frontmcp/host-express';

import { describeHostConformance } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

// Express 5 comes with @nestjs/platform-express; the workspace's own Express is 4
jest.mock('express', () =>
  jest.requireActual(
    require.resolve('express', {
      paths: [path.dirname(require.resolve('@nestjs/platform-express/package.json'))],
    }),
  ),
);

quietServerLogs();

it('runs the Express host on Express 5', () => {
  expect((jest.requireMock('express') as { query?: unknown }).query).toBeUndefined();
});

describeHostConformance('the Express host on Express 5', { host: (options) => new ExpressHostAdapter(options) });
