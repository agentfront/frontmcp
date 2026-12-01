// The node:http host answers every request as the Express host does, with Express 5 installed (#948).
import * as path from 'node:path';

import { describeParityWithExpress } from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.parity';

// Express 5 comes with @modelcontextprotocol/sdk; the workspace's own Express is 4
jest.mock('express', () =>
  jest.requireActual(
    require.resolve('express', {
      paths: [path.dirname(require.resolve('@modelcontextprotocol/sdk/package.json'))],
    }),
  ),
);

it('runs the Express host on Express 5', () => {
  // Express 5 dropped `express.query`
  expect((jest.requireMock('express') as { query?: unknown }).query).toBeUndefined();
});

describeParityWithExpress(5);
