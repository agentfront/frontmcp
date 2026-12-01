// Generated requests answer the same on the node:http host and the Express host, with Express 4 installed (#1584).
import {
  COMPARISON_CASES,
  COMPARISON_OPTIONS,
  COMPARISON_SEED,
  comparisonRoutes,
  describeDifference,
  differencesBetween,
  generatedExchanges,
  wholeAnswerDifference,
} from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.comparison';
import { startPair, type HostPair } from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.parity';

describe(`generated requests on Express 4 (seed ${COMPARISON_SEED}, ${COMPARISON_CASES} requests)`, () => {
  let pair: HostPair;
  const env = process.env['NODE_ENV'];

  beforeAll(async () => {
    // Production error pages carry no stack trace, whose file names differ between the hosts
    process.env['NODE_ENV'] = 'production';
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // The 1.x host's one-time notices
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    pair = await startPair({ major: 4 }, COMPARISON_OPTIONS, comparisonRoutes);
  });

  afterAll(async () => {
    process.env['NODE_ENV'] = env;
    await pair.close();
    jest.restoreAllMocks();
  });

  it('get the whole answer from the 1.x node:http host that the Express host gives', async () => {
    const differences = await differencesBetween(pair, generatedExchanges(), wholeAnswerDifference);

    expect(differences.map(describeDifference)).toEqual([]);
  });
});
