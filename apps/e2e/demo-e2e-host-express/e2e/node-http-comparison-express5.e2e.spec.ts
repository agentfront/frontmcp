// Generated requests answer the same on the node:http host and the Express host, with Express 5 installed (#1584).
import {
  COMPARISON_CASES,
  COMPARISON_OPTIONS,
  COMPARISON_SEED,
  comparisonRoutes,
  describeDifference,
  differencesBetween,
  generatedExchanges,
  nativeOutcomeDifference,
} from '../../../../libs/host-express/src/__tests__/node-http.host.comparison';
import { startPair, type HostPair } from '../../../../libs/host-express/src/__tests__/node-http.host.parity';

describe(`generated requests on Express 5 (seed ${COMPARISON_SEED}, ${COMPARISON_CASES} requests)`, () => {
  const env = process.env['NODE_ENV'];

  beforeAll(() => {
    // Production error pages carry no stack trace, whose file names differ between the hosts
    process.env['NODE_ENV'] = 'production';
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterAll(() => {
    process.env['NODE_ENV'] = env;
    jest.restoreAllMocks();
  });

  it('runs the Express host on Express 5', () => {
    expect((jest.requireActual('express') as { query?: unknown }).query).toBeUndefined();
  });

  it('get the same route, status and parsed values from the built-in host, but for its listed differences', async () => {
    const pair: HostPair = await startPair(COMPARISON_OPTIONS, comparisonRoutes);
    try {
      const differences = await differencesBetween(pair, generatedExchanges(), nativeOutcomeDifference);

      expect(differences.map(describeDifference)).toEqual([]);
    } finally {
      await pair.close();
    }
  });
});
