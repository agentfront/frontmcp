import { ORCHESTRATED_AUTH_ACCESSOR, type OrchestratedAuthAccessor } from '@frontmcp/auth/schemas';

import { type Scope } from '../../scope/scope.instance';
import { type RunCaller } from '../run-caller';
import { contextOfRun } from '../run-context';

const caller = {
  request: {
    originId: 'origin-1',
    sessionId: 'anon:request-1',
    authInfo: { token: 'the-access-token', user: { sub: 'nour' } },
  },
  isGlobalRateLimitTaken: false,
  call: {},
} as unknown as RunCaller;

const orchestratedTokenStore = {
  getProviderIds: async () => ['github'],
  hasTokens: async () => true,
  getAccessToken: async (_authorizationId: string, provider: string) => `the ${provider} token`,
};

function scopeWith(auth: object): Scope {
  return { id: 'root', auth, metadata: {}, logger: { warn: jest.fn() } } as unknown as Scope;
}

describe('the request context of a run in another place than its call', () => {
  it('reads the providers its caller linked', async () => {
    const context = await contextOfRun(scopeWith({ options: { mode: 'remote' }, orchestratedTokenStore }), caller, {});

    const linked = context.getContextTokens().get(ORCHESTRATED_AUTH_ACCESSOR) as OrchestratedAuthAccessor | undefined;
    expect(linked?.getProviderIds()).toEqual(['github']);
    await expect(linked?.getToken('github')).resolves.toBe('the github token');
  });

  it('has none on a server that links no providers', async () => {
    const context = await contextOfRun(scopeWith({ options: { mode: 'transparent' } }), caller, {});

    expect(context.getContextTokens().has(ORCHESTRATED_AUTH_ACCESSOR)).toBe(false);
  });
});
