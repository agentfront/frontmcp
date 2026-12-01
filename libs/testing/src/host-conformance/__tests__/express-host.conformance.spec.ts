// The Express host on Express 4, the workspace's own, passes the host conformance cases but for its listed deviations.
import { hostKit } from '@frontmcp/sdk';

import { describeHostConformance } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

quietServerLogs();

it('runs the Express host on Express 4', () => {
  expect((jest.requireActual('express') as { query?: unknown }).query).toBeInstanceOf(Function);
});

const { ExpressHostAdapter } = hostKit().loadExpressHost();

describeHostConformance('the Express host on Express 4', {
  host: (options) => new ExpressHostAdapter(options),
  deviations: {
    'query.flat': 'Express 4 parses the query string with qs, so filter[a]=1 becomes { filter: { a: "1" } }',
    'conditional-requests.if-none-match-first':
      'fresh 0.5 lets If-Modified-Since veto a matching If-None-Match when the answer has no Last-Modified',
  },
});
