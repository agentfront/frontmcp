import { test } from '../test-fixture';

jest.mock('../../server/test-server', () => {
  const server = { info: { baseUrl: 'http://localhost:4000', port: 4000, pid: 1 }, stop: async () => undefined };
  return { TestServer: { start: async () => server, connect: () => server } };
});

jest.mock('../../client/mcp-test-client', () => {
  const client = { connect: async () => undefined, disconnect: async () => undefined, isConnected: () => true };
  return { McpTestClient: { create: () => ({ build: () => client }) } };
});

jest.mock('../../client/mcp-test-client.builder', () => ({ McpTestClientBuilder: class {} }));

jest.setTimeout(100);

const LONGER_THAN_CONFIGURED = 200;
const OWN_LIMIT = 10_000;
const ended: string[] = [];

async function end(name: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, LONGER_THAN_CONFIGURED));
  ended.push(name);
}

test.describe('a test with a time limit of its own', () => {
  test.use({ server: 'unused.ts' });

  test('may take longer than the limit of the configuration', ({ server }) => end(typeof server), OWN_LIMIT);

  test.each([['first'], ['second']])('may do so for each row (%s)', ({ server: _server }, row) => end(row), OWN_LIMIT);
});

it('ended each of them', () => {
  expect(ended).toEqual(['object', 'first', 'second']);
});
