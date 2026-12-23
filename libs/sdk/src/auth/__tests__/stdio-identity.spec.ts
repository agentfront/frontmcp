import { userInfo } from 'node:os';

import { parseAuthOptions, type AuthOptionsInput } from '@frontmcp/auth';

import { AuthConfigurationError } from '../../errors';
import type { Scope } from '../../scope/scope.instance';
import { OS_USER_ISSUER, resolveStdioAuthorization, STDIO_TOKEN_ENV } from '../stdio-identity';

type VerifyOutput =
  | { kind: 'authorized'; authorization: { token: string; user: { sub: string; iss?: string } } }
  | { kind: 'unauthorized'; prmMetadataHeader: string };

function scopeWith(auth: AuthOptionsInput, verifyOutput?: VerifyOutput) {
  const runFlow = jest.fn().mockResolvedValue(verifyOutput);
  const scope = { auth: { options: parseAuthOptions(auth) }, entryPath: '', routeBase: '', runFlow };
  return { scope: scope as unknown as Scope, runFlow };
}

const transparent = { mode: 'transparent' as const, provider: 'https://idp.example.com' };

describe('resolveStdioAuthorization', () => {
  it('leaves the caller anonymous without auth.stdio', async () => {
    const { scope } = scopeWith({ mode: 'public' });
    await expect(resolveStdioAuthorization(scope, {})).resolves.toBeUndefined();
  });

  describe("identity 'env'", () => {
    const verified: VerifyOutput = {
      kind: 'authorized',
      authorization: { token: 'tok', user: { sub: 'user-1', iss: 'https://idp.example.com' } },
    };

    it('verifies the FRONTMCP_STDIO_TOKEN token as a bearer token of a local request', async () => {
      const { scope, runFlow } = scopeWith({ ...transparent, stdio: { identity: 'env' } }, verified);

      const authorization = await resolveStdioAuthorization(scope, { [STDIO_TOKEN_ENV]: 'env-token' });

      expect(authorization?.user.sub).toBe('user-1');
      expect(runFlow).toHaveBeenCalledWith('session:verify', {
        request: expect.objectContaining({ headers: { host: 'localhost', authorization: 'Bearer env-token' } }),
        sessionless: true,
      });
    });

    it.each([
      [{ header: 'X-Api-Key', scheme: '' }, { 'x-api-key': 'env-token' }],
      [{ header: 'x-mcp-auth', scheme: 'Token' }, { 'x-mcp-auth': 'Token env-token' }],
      [{}, { authorization: 'Bearer env-token' }],
    ])('presents the token in the header and scheme static mode reads (%j)', async (placement, sent) => {
      const { scope, runFlow } = scopeWith(
        { mode: 'static', tokens: ['env-token'], ...placement, stdio: { identity: 'env' } },
        verified,
      );

      await resolveStdioAuthorization(scope, { [STDIO_TOKEN_ENV]: 'env-token' });

      expect(runFlow.mock.calls[0][1].request.headers).toEqual({ host: 'localhost', ...sent });
    });

    it('prefers auth.stdio.token over the environment', async () => {
      const { scope, runFlow } = scopeWith(
        { ...transparent, stdio: { identity: 'env', token: 'config-token' } },
        verified,
      );

      await resolveStdioAuthorization(scope, { [STDIO_TOKEN_ENV]: 'env-token' });

      expect(runFlow.mock.calls[0][1].request.headers.authorization).toBe('Bearer config-token');
    });

    it('refuses to start without a token, naming the variable', async () => {
      const { scope } = scopeWith({ ...transparent, stdio: { identity: 'env' } }, verified);

      const failure = resolveStdioAuthorization(scope, {});

      await expect(failure).rejects.toBeInstanceOf(AuthConfigurationError);
      await expect(failure).rejects.toThrow(/found no token/);
    });

    it('refuses to start when the auth refuses the token', async () => {
      const { scope } = scopeWith(
        { ...transparent, stdio: { identity: 'env' } },
        { kind: 'unauthorized', prmMetadataHeader: 'Bearer error="invalid_token"' },
      );

      await expect(resolveStdioAuthorization(scope, { [STDIO_TOKEN_ENV]: 'expired' })).rejects.toThrow(
        /refused the token/,
      );
    });

    it('refuses a token that names no caller', async () => {
      const { scope } = scopeWith(
        { mode: 'public', stdio: { identity: 'env' } },
        { kind: 'authorized', authorization: { token: '', user: { sub: 'anon:1' } } },
      );

      await expect(resolveStdioAuthorization(scope, { [STDIO_TOKEN_ENV]: 'tok' })).rejects.toThrow(/names no caller/);
    });
  });

  describe("identity 'os-user'", () => {
    it('names the local OS user, unverified, with no scopes', async () => {
      const { scope } = scopeWith({ mode: 'public', stdio: { identity: 'os-user' } });
      const { username } = userInfo();

      const authorization = await resolveStdioAuthorization(scope, {});

      expect(authorization).toMatchObject({ token: '', user: { sub: `os-user:${username}`, iss: OS_USER_ISSUER } });
      expect(authorization?.user).not.toHaveProperty('scope');
    });

    it('refuses to start in a mode that admits no anonymous callers', async () => {
      const { scope } = scopeWith({ ...transparent, stdio: { identity: 'os-user' } });

      await expect(resolveStdioAuthorization(scope, {})).rejects.toThrow(/admits no anonymous callers/);
    });

    it('is accepted where transparent mode admits anonymous callers', async () => {
      const { scope } = scopeWith({ ...transparent, allowAnonymous: true, stdio: { identity: 'os-user' } });

      await expect(resolveStdioAuthorization(scope, {})).resolves.toBeDefined();
    });
  });

  describe('identity function', () => {
    it('serves the claims it builds from the environment, with principal and tenant', async () => {
      const identity = jest.fn((env: Readonly<Record<string, string | undefined>>) => ({
        sub: `cli:${env['CLI_USER']}`,
        roles: ['admin'],
        org: 'acme',
      }));
      const { scope } = scopeWith({ ...transparent, tenant: 'org', stdio: { identity } });

      const authorization = await resolveStdioAuthorization(scope, { CLI_USER: 'dana' });

      expect(identity).toHaveBeenCalledWith({ CLI_USER: 'dana' });
      expect(authorization).toMatchObject({
        token: '',
        user: { sub: 'cli:dana', roles: ['admin'] },
        principal: { kind: 'person' },
        tenant: 'acme',
      });
    });

    it('refuses claims that name no tenant when auth.tenant is set, and serves them with tenantRequired: false', async () => {
      const identity = () => ({ sub: 'cli:dana' });
      const required = scopeWith({ ...transparent, tenant: 'org', stdio: { identity } });
      const optional = scopeWith({ ...transparent, tenant: 'org', tenantRequired: false, stdio: { identity } });

      await expect(resolveStdioAuthorization(required.scope, {})).rejects.toThrow(/name no tenant/);
      const authorization = await resolveStdioAuthorization(optional.scope, {});
      expect(authorization?.user.sub).toBe('cli:dana');
      expect(authorization).not.toHaveProperty('tenant');
    });

    it('says tenantRequired refuses every caller when no tenant resolver is set', async () => {
      const { scope } = scopeWith({
        ...transparent,
        tenantRequired: true,
        stdio: { identity: () => ({ sub: 'cli:dana', org: 'acme' }) },
      });

      await expect(resolveStdioAuthorization(scope, {})).rejects.toThrow(
        'auth.tenantRequired is true and no auth.tenant resolver is set',
      );
    });

    it("carries the issuer of the scope's sign-in, on a server with several", async () => {
      const { scope } = scopeWith({ ...transparent, stdio: { identity: () => ({ sub: 'cli:dana' }) } });

      const withSeveral = { ...scope, signInIssuer: 'https://idp.example.com' } as unknown as Scope;

      await expect(resolveStdioAuthorization(withSeveral, {})).resolves.toMatchObject({
        signInIssuer: 'https://idp.example.com',
      });
      await expect(resolveStdioAuthorization(scope, {})).resolves.not.toHaveProperty('signInIssuer');
    });

    it('leaves the caller anonymous when it returns undefined', async () => {
      const { scope } = scopeWith({ mode: 'public', stdio: { identity: async () => undefined } });
      await expect(resolveStdioAuthorization(scope, {})).resolves.toBeUndefined();
    });

    it.each([[{ sub: '' }], [{ sub: 'anon:abc' }], [{} as { sub: string }]])(
      'refuses claims without a sub naming a caller (%j)',
      async (claims) => {
        const { scope } = scopeWith({ mode: 'public', stdio: { identity: () => claims } });
        await expect(resolveStdioAuthorization(scope, {})).rejects.toThrow(/without a sub naming a caller/);
      },
    );
  });

  it('rejects an identity that is not env, os-user or a function', () => {
    expect(() => parseAuthOptions({ mode: 'public', stdio: { identity: 'keychain' as 'env' } })).toThrow();
  });
});
