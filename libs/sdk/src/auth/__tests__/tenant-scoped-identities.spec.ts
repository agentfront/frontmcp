/**
 * With `auth.tenant`, the identities that key the secure store, `this.credentials` and session-scoped storage of a
 * caller without a verified session hold the caller's tenant (#1630). Without a tenant they are as before.
 */
import { CredentialsAccessorImpl, SessionCredentialVault, type QualifiedUser } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { FrontMcpContext } from '../../context/frontmcp-context';
import { resolveRequestSub } from '../credentials/credentials.providers';
import { sessionScopeIdentity } from '../session-scope-identity';

function callerOf(sub: string, extra: Record<string, unknown> = {}): FrontMcpContext {
  const user = { iss: 'https://idp.example.com', sub };
  return { authInfo: { clientId: sub, user, extra: { user, ...extra } } } as unknown as FrontMcpContext;
}

describe('sessionScopeIdentity with a tenant', () => {
  it('is the same as before without a tenant', () => {
    expect(sessionScopeIdentity(callerOf('alice'))).toBe('principal:alice');
    expect(sessionScopeIdentity(callerOf('alice', { principalIssuer: 'https://other.example' }))).toBe(
      'issuer-principal:https%3A%2F%2Fother.example:alice',
    );
    // A token without an `iss`, which `verifyIssuer: false` accepts
    expect(sessionScopeIdentity(callerOf('alice', { principalIssuer: '' }))).toBe('issuer-principal::alice');
  });

  it('keeps the same subject in two tenants apart', () => {
    const acme = sessionScopeIdentity(callerOf('alice', { tenant: 'acme' }));

    expect(acme).not.toBe(sessionScopeIdentity(callerOf('alice', { tenant: 'globex' })));
    expect(acme).not.toBe('principal:alice');
  });

  it('is the verified session whatever the tenant', () => {
    const verified = { ...callerOf('alice', { tenant: 'acme' }), verifiedSessionId: 'session-1' } as FrontMcpContext;

    expect(sessionScopeIdentity(verified)).toBe('session-1');
  });
});

describe('resolveRequestSub with a tenant', () => {
  it('is the subject alone without a tenant, as before', () => {
    expect(resolveRequestSub(callerOf('alice'))).toBe('alice');
  });

  it('keeps the same subject in two tenants apart', () => {
    const acme = resolveRequestSub(callerOf('alice', { tenant: 'acme' }));

    expect(acme).not.toEqual(resolveRequestSub(callerOf('alice', { tenant: 'globex' })));
    expect(acme).toMatchObject({ sub: 'alice' });
  });

  it('keeps a record stored under a bare subject shaped like a tenant key its owner’s, and no tenant caller’s', async () => {
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    await storage.connect();
    const vault = new SessionCredentialVault({ storage, pepper: 'tenant-spec-pepper-32-bytes-minimum' });
    const credentialsOf = (ctx: FrontMcpContext) =>
      new CredentialsAccessorImpl({
        vault,
        resolveSub: () => resolveRequestSub(ctx),
        signingSecret: 's',
        basePath: '/',
      });
    const tenantCaller = callerOf('alice', { tenant: 'acme' });
    const tenantKey = (resolveRequestSub(tenantCaller) as QualifiedUser).qualified;

    for (const legacySubject of [tenantKey, `~${tenantKey}`]) {
      await vault.store(legacySubject, await vault.rotateVault(legacySubject), 'crm', { secret: legacySubject });

      expect(resolveRequestSub(callerOf(legacySubject))).toBe(legacySubject);
      await expect(credentialsOf(callerOf(legacySubject)).get('crm')).resolves.toEqual({ secret: legacySubject });
    }
    await expect(credentialsOf(tenantCaller).get('crm')).resolves.toBeUndefined();
  });
});
