/** The sign-in endpoints read what a request sends in linear time, however long a run of one character is in it. */
import 'reflect-metadata';

import { DcrClientRegistry } from '@frontmcp/auth';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { httpInputSchema, HttpJsonSchema } from '../../../common';
import { validateAuthorizationIssuer } from '../../instances/instance.local-primary-auth';
import OauthRegisterFlow from '../oauth.register.flow';
import OauthTokenFlow from '../oauth.token.flow';

const LONG = 200_000;
const LIMIT_MS = 1_000;

async function timed(run: () => unknown): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

const metadata = (name: string) =>
  ({ name, plan: { pre: ['parseInput'] }, inputSchema: httpInputSchema, outputSchema: HttpJsonSchema }) as never;

function localScope() {
  const scope = createMockScopeEntry({ auth: { mode: 'local' } as never });
  const dcr = { initialAccessToken: 'made-up-registration-token' };
  Object.assign(scope.auth, {
    dcrClientRegistry: new DcrClientRegistry(dcr),
    getDcrConfig: () => dcr,
    isDcrEnabled: () => true,
  });
  return scope;
}

describe('a long run of one character', () => {
  it('in the Authorization header of a registration', async () => {
    const input = createMockHttpRequest({
      method: 'POST',
      path: '/oauth/register',
      headers: { authorization: `Bearer${' '.repeat(LONG)}x\ny` },
      body: { redirect_uris: ['http://localhost:8080/cb'] },
    });
    const flow = new OauthRegisterFlow(metadata('oauth:register'), input, localScope(), jest.fn(), new Map());

    expect(
      await timed(() => runFlowStages(flow, ['parseInput', 'validateInput', 'registerClient', 'respondRegistration'])),
    ).toBeLessThan(LIMIT_MS);
  });

  it('in the Authorization header of a token request', async () => {
    const input = createMockHttpRequest({
      method: 'POST',
      path: '/oauth/token',
      headers: { authorization: `Basic${' '.repeat(LONG)}x\ny` },
      body: { grant_type: 'refresh_token', refresh_token: 'made-up' },
    });
    const flow = new OauthTokenFlow(metadata('oauth:token'), input, localScope(), jest.fn(), new Map());

    expect(await timed(() => runFlowStages(flow, ['parseInput']))).toBeLessThan(LIMIT_MS);
  });

  it('in the iss of an authorization response', async () => {
    const received = `https://idp.example.com${'/'.repeat(LONG)}x`;

    expect(await timed(() => validateAuthorizationIssuer(received, 'https://idp.example.com'))).toBeLessThan(LIMIT_MS);
    expect(validateAuthorizationIssuer('https://idp.example.com//', 'https://idp.example.com')).toEqual({ ok: true });
  });
});
