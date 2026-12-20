// The Express host of @frontmcp/host-express on Express 4 passes the host conformance cases but for its listed deviations.
import { ExpressHostAdapter } from '@frontmcp/host-express';

import { describeHostConformance } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

// The workspace's own Express is 5; @frontmcp/express-v4-alias is Express 4 under another name
jest.mock('express', () => jest.requireActual('@frontmcp/express-v4-alias'));

quietServerLogs();

it('runs the Express host on Express 4', () => {
  expect((jest.requireMock('express') as { query?: unknown }).query).toBeInstanceOf(Function);
});

describeHostConformance('the Express host on Express 4', {
  host: (options) => new ExpressHostAdapter(options),
  deviations: {
    'query.flat': 'Express 4 parses the query string with qs, so filter[a]=1 becomes { filter: { a: "1" } }',
    'conditional-requests.if-none-match-first':
      'fresh 0.5 lets If-Modified-Since veto a matching If-None-Match when the answer has no Last-Modified',
  },
});
