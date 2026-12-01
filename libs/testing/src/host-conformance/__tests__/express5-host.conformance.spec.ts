// The Express host and @frontmcp/host-express on Express 5 pass the host conformance cases.
import * as path from 'node:path';

import { ExpressHostAdapter as PackagedExpressHostAdapter } from '@frontmcp/host-express';
import { hostKit } from '@frontmcp/sdk';

import { describeHostConformance } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

// Express 5 comes with @modelcontextprotocol/sdk; the workspace's own Express is 4
jest.mock('express', () =>
  jest.requireActual(
    require.resolve('express', {
      paths: [path.dirname(require.resolve('@modelcontextprotocol/sdk/package.json'))],
    }),
  ),
);

quietServerLogs();

it('runs the Express host on Express 5', () => {
  expect((jest.requireMock('express') as { query?: unknown }).query).toBeUndefined();
});

const { ExpressHostAdapter } = hostKit().loadExpressHost();

describeHostConformance('the Express host on Express 5', { host: (options) => new ExpressHostAdapter(options) });

describeHostConformance('@frontmcp/host-express on Express 5', {
  host: (options) => new PackagedExpressHostAdapter(options),
});
