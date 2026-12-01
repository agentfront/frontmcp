// Generated requests answer the same on the node:http host and the Express host, with Express 5 installed (#1584).
import * as path from 'node:path';

import {
  COMPARISON_CASES,
  COMPARISON_OPTIONS,
  COMPARISON_SEED,
  comparisonRoutes,
  describeDifference,
  differencesBetween,
  generatedExchanges,
  nativeOutcomeDifference,
  wholeAnswerDifference,
} from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.comparison';
import { startPair, type HostPair } from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.parity';

// Express 5 comes with @modelcontextprotocol/sdk; the workspace's own Express is 4
jest.mock('express', () =>
  jest.requireActual(
    require.resolve('express', {
      paths: [path.dirname(require.resolve('@modelcontextprotocol/sdk/package.json'))],
    }),
  ),
);

describe(`generated requests on Express 5 (seed ${COMPARISON_SEED}, ${COMPARISON_CASES} requests)`, () => {
  const env = process.env['NODE_ENV'];

  beforeAll(() => {
    // Production error pages carry no stack trace, whose file names differ between the hosts
    process.env['NODE_ENV'] = 'production';
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // The 1.x host's one-time notices
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => {
    process.env['NODE_ENV'] = env;
    jest.restoreAllMocks();
  });

  it('runs the Express host on Express 5', () => {
    expect((jest.requireMock('express') as { query?: unknown }).query).toBeUndefined();
  });

  it('get the whole answer from the 1.x node:http host that the Express host gives', async () => {
    const pair: HostPair = await startPair({ major: 5 }, COMPARISON_OPTIONS, comparisonRoutes);
    try {
      const differences = await differencesBetween(pair, generatedExchanges(), wholeAnswerDifference);

      expect(differences.map(describeDifference)).toEqual([]);
    } finally {
      await pair.close();
    }
  });

  it('get the same route, status and parsed values from the native host, but for its listed differences', async () => {
    const pair: HostPair = await startPair({ major: 5 }, COMPARISON_OPTIONS, comparisonRoutes, { native: true });
    try {
      const differences = await differencesBetween(pair, generatedExchanges(), nativeOutcomeDifference);

      expect(differences.map(describeDifference)).toEqual([]);
    } finally {
      await pair.close();
    }
  });
});
