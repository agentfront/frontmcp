/** Which options of the config's `http` reach a shared server: each one is kept, or is the shared server's own. */
import type { HttpOptionsInput } from '../../common';
import { httpOptionsSchema } from '../../common/types/options/http/schema';
import { keptHttpOptions } from '../shared-serve';

const SHARED_SERVERS_OWN = ['port', 'socketPath', 'cors', 'security', 'hostFactory', 'userContent'];

const KEPT = {
  entryPath: '/mcp',
  routes: [{ method: 'GET', path: '/state', fetch: () => new Response('ok') }],
  auth: {},
  bodyLimit: '1mb',
  urlencodedLimit: '10kb',
  headersTimeout: 5_000,
  requestTimeout: 10_000,
  maxConnections: 64,
  maxPendingBodies: 8,
  securityHeaders: { frameOptions: 'DENY' },
  forwardHeaders: ['x-acme-*'],
  landingPage: false,
} satisfies HttpOptionsInput;

describe("the config's http options on a shared server", () => {
  it('keeps the options that are not about where it listens and who may ask', () => {
    const http = { ...KEPT, port: 4100, socketPath: '/tmp/s.sock', cors: { origin: true }, security: { strict: true } };

    expect(keptHttpOptions(http)).toEqual(KEPT);
  });

  it('decides on each option there is: a new one goes into the kept ones or into the list of its own', () => {
    expect([...Object.keys(KEPT), ...SHARED_SERVERS_OWN].sort()).toEqual(Object.keys(httpOptionsSchema.shape).sort());
  });
});
