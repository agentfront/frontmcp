import {
  detectPrincipal,
  detectPrincipalForMode,
  isAuthPrincipal,
  resolvePrincipal,
  tokenSubject,
  type AuthPrincipal,
} from '../principal';

describe('detectPrincipal', () => {
  it('names a person: a subject that is not its client, with when they signed in', () => {
    expect(
      detectPrincipal({
        sub: 'user-42',
        azp: 'desk-app',
        client_id: 'desk-app',
        auth_time: 1_700_000_000,
        iat: 1_700_003_600,
      }),
    ).toEqual({ kind: 'person', sub: 'user-42', clientId: 'desk-app', authTime: 1_700_000_000 });
  });

  it('reports when the person signed in only from auth_time, never from iat', () => {
    expect(detectPrincipal({ sub: 'user-42', iat: 1_800_000_000 })).toEqual({ kind: 'person', sub: 'user-42' });
  });

  it('reports no sign-in time for an auth_time over 60 seconds after the token was issued', () => {
    const issued = 1_700_000_000;

    expect(detectPrincipal({ sub: 'user-42', auth_time: issued + 30, iat: issued }).authTime).toBe(issued + 30);
    expect(detectPrincipal({ sub: 'user-42', auth_time: issued + 3600, iat: issued }).authTime).toBeUndefined();
    expect(detectPrincipal({ sub: 'user-42', auth_time: Date.now() / 1000 + 3600 }).authTime).toBeUndefined();
  });

  it.each([
    ['Auth0 client credentials (gty)', { sub: 'svc@clients', gty: 'client-credentials', azp: 'svc' }],
    ['a client_credentials gty', { sub: 'svc', gty: 'client_credentials' }],
    ['a Microsoft Entra app token (idtyp)', { sub: 'service-principal-oid', idtyp: 'app', azp: 'app-id' }],
    ['RFC 9068: the subject is the client_id', { sub: 'billing-service', client_id: 'billing-service' }],
    ['the subject is the azp', { sub: 'billing-service', azp: 'billing-service' }],
    ['Okta: the subject is the cid', { sub: '0oa1b2c3', cid: '0oa1b2c3' }],
    ['Entra v1: the subject is the appid', { sub: 'app-guid', appid: 'app-guid' }],
    ['no sub: named by its client_id', { client_id: 'billing-service' }],
    ['no sub: named by its azp', { azp: 'billing-service' }],
    ['no sub, client credentials with a profile', { client_id: 'svc', gty: 'client-credentials', email: 'ops@x.io' }],
  ])('names a machine: %s', (_label, claims) => {
    expect(detectPrincipal(claims).kind).toBe('machine');
  });

  it.each([
    ['a sign-in session', { azp: 'desk-app', sid: 'session-1' }],
    ['a sign-in time', { client_id: 'desk-app', auth_time: 1_700_000_000 }],
    ['an email address', { azp: 'desk-app', email: 'ada@example.com' }],
    ['a user name', { azp: 'desk-app', preferred_username: 'ada' }],
    ['a subject that is not a string', { sub: 1001, client_id: 'desk-app', email: 'ada@example.com' }],
  ])("names no one for a person's token without sub: %s", (_label, claims) => {
    expect(tokenSubject(claims)).toBe('');
    expect(detectPrincipal(claims).kind).toBe('anonymous');
  });

  it('reports the grant type a token names, client credentials normalized', () => {
    expect(detectPrincipal({ sub: 'svc@clients', gty: 'client-credentials' }).grantType).toBe('client_credentials');
    expect(detectPrincipal({ sub: 'user-42', gty: 'password' })).toEqual({
      kind: 'person',
      sub: 'user-42',
      grantType: 'password',
    });
  });

  it('names the client by client_id, else azp, else cid', () => {
    expect(detectPrincipal({ sub: 'u', client_id: 'a', azp: 'b', cid: 'c' }).clientId).toBe('a');
    expect(detectPrincipal({ sub: 'u', azp: 'b', cid: 'c' }).clientId).toBe('b');
    expect(detectPrincipal({ sub: 'u', cid: 'c' }).clientId).toBe('c');
  });

  it.each([{}, { sub: '' }, { sub: 'anon:3f2a' }])('names no one for %j', (claims) => {
    expect(detectPrincipal(claims).kind).toBe('anonymous');
  });

  it('ignores claims of the wrong type', () => {
    expect(detectPrincipal({ sub: 'user-42', client_id: 42, auth_time: '1700000000', gty: false })).toEqual({
      kind: 'person',
      sub: 'user-42',
    });
  });
});

describe('detectPrincipalForMode', () => {
  it('reads a static key caller as a machine, with the details its claims give', () => {
    expect(detectPrincipalForMode({ sub: 'static:desk', client_id: 'desk' }, 'static')).toEqual({
      kind: 'machine',
      sub: 'static:desk',
      clientId: 'desk',
    });
  });

  it('detects the principal of every other mode from its claims', () => {
    expect(detectPrincipalForMode({ sub: 'anon:42' }, 'public').kind).toBe('anonymous');
    expect(detectPrincipalForMode({ sub: 'user-42', email: 'ada@example.com' }, 'transparent').kind).toBe('person');
  });
});

describe('resolvePrincipal', () => {
  const keycloakServiceAccount = {
    sub: 'f81d4fae-7dec-11d0',
    azp: 'sync-service',
    preferred_username: 'service-account-sync-service',
  };

  it('is the detected principal without a resolver', async () => {
    expect(await resolvePrincipal(keycloakServiceAccount)).toEqual(detectPrincipal(keycloakServiceAccount));
  });

  it("takes the fields a resolver changes, sync or async, and keeps the detected ones it doesn't", async () => {
    const byUsername = (claims: Readonly<Record<string, unknown>>) =>
      String(claims['preferred_username']).startsWith('service-account-') ? { kind: 'machine' as const } : undefined;

    expect(await resolvePrincipal(keycloakServiceAccount, byUsername)).toEqual({
      kind: 'machine',
      sub: 'f81d4fae-7dec-11d0',
      clientId: 'sync-service',
    });
    expect(await resolvePrincipal({ sub: 'user-42' }, async () => ({ sub: 'hub:user-42' }))).toEqual({
      kind: 'person',
      sub: 'hub:user-42',
    });
    expect(await resolvePrincipal({ sub: 'user-42' }, () => undefined)).toEqual({ kind: 'person', sub: 'user-42' });
    expect(
      await resolvePrincipal({ sub: 'svc', iat: 5 }, () => ({ kind: 'machine', grantType: 'client_credentials' })),
    ).toEqual({ kind: 'machine', sub: 'svc', grantType: 'client_credentials' });
    expect(await resolvePrincipal({ sub: 'guest-7' }, () => ({ kind: 'anonymous' }))).toEqual({
      kind: 'anonymous',
      sub: 'guest-7',
    });
  });

  it('gets the claims and the detected principal', async () => {
    const resolver = jest.fn(() => undefined);
    await resolvePrincipal({ sub: 'user-42' }, resolver);

    expect(resolver).toHaveBeenCalledWith({ sub: 'user-42' }, { kind: 'person', sub: 'user-42' });
  });

  it('keeps only the fields of a principal from what a resolver answers', async () => {
    const resolved = await resolvePrincipal({ sub: 'user-42' }, () => ({ kind: 'person', tenant: 'acme' }) as never);

    expect(resolved).toEqual({ kind: 'person', sub: 'user-42' });
  });

  it('makes the caller anonymous, and reports why, when a resolver fails or answers what is not a principal', async () => {
    const reported: string[] = [];
    const onError = (message: string) => reported.push(message);
    const resolveWith = (resolver: () => unknown) => resolvePrincipal({ sub: 'user-42' }, resolver as never, onError);

    const principals = [
      await resolveWith(() => {
        throw new Error('directory unreachable');
      }),
      await resolveWith(async () => Promise.reject(new Error('directory unreachable'))),
      await resolveWith(() => ({ kind: 'robot' })),
      await resolveWith(() => ({ authTime: 'yesterday' })),
      await resolveWith(() => ({ clientId: 7 })),
      await resolveWith(() => 'machine'),
      await resolveWith(() => ['machine']),
    ];

    expect(principals).toEqual(Array(7).fill({ kind: 'anonymous', sub: 'user-42' }));
    expect(reported).toEqual([
      'The principal resolver failed: directory unreachable; the caller is treated as anonymous',
      'The principal resolver failed: directory unreachable; the caller is treated as anonymous',
      'The principal resolver answered a principal FrontMCP cannot use (kind "robot"); the caller is treated as anonymous',
      'The principal resolver answered a principal FrontMCP cannot use (authTime "yesterday"); the caller is treated as anonymous',
      'The principal resolver answered a principal FrontMCP cannot use (clientId 7); the caller is treated as anonymous',
      'The principal resolver answered a principal FrontMCP cannot use (value "machine"); the caller is treated as anonymous',
      'The principal resolver answered a principal FrontMCP cannot use (kind undefined); the caller is treated as anonymous',
    ]);
  });
});

describe('isAuthPrincipal', () => {
  it('accepts a principal and refuses anything else', () => {
    const principal: AuthPrincipal = { kind: 'machine', sub: 'svc' };

    expect(
      [principal, { kind: 'person', sub: 1 }, { kind: 'robot', sub: 'x' }, null, 'person'].map(isAuthPrincipal),
    ).toEqual([true, false, false, false, false]);
  });

  it('checks every optional field that is present', () => {
    const full: AuthPrincipal = { kind: 'person', sub: 'u', clientId: 'c', authTime: 1, grantType: 'password' };

    expect(
      [
        full,
        { kind: 'person', sub: 'u', authTime: 'yesterday' },
        { kind: 'person', sub: 'u', authTime: Number.NaN },
        { kind: 'person', sub: 'u', clientId: 7 },
        { kind: 'person', sub: 'u', grantType: false },
      ].map(isAuthPrincipal),
    ).toEqual([true, false, false, false, false]);
  });
});

describe('detectPrincipal for a workload token (WAG)', () => {
  const WAG_GTY = 'urn:ietf:params:oauth:grant-profile:wag';
  const claims = {
    iss: 'https://mcp.example.com',
    sub: 'wag:acme-agents:agent-7',
    gty: WAG_GTY,
    wag: { iss: 'https://wip.example.com', sub: 'agent-7', entry: 'acme-agents' },
  };

  it('names a machine with the workload and no client on a token this server issued', () => {
    expect(detectPrincipal(claims, { issuedHere: true })).toEqual({
      kind: 'machine',
      sub: 'wag:acme-agents:agent-7',
      grantType: WAG_GTY,
      workload: { issuer: 'https://wip.example.com', subject: 'agent-7', entry: 'acme-agents' },
    });
  });

  it('keeps the WAG gty of a token from another issuer a person, with no workload', () => {
    const detected = detectPrincipal(claims);
    expect(detected.kind).toBe('person');
    expect(detected.workload).toBeUndefined();
    expect(detected.grantType).toBeUndefined();
  });

  it('ignores a client a token from this server names next to the WAG gty', () => {
    const detected = detectPrincipal({ ...claims, client_id: 'agent-client' }, { issuedHere: true });
    expect(detected.clientId).toBeUndefined();
  });

  it('does not take a malformed wag claim as a workload', () => {
    expect(detectPrincipal({ ...claims, wag: { iss: 'x' } }, { issuedHere: true }).workload).toBeUndefined();
  });

  it('keeps the workload through a principal resolver', async () => {
    const resolved = await resolvePrincipal(claims, () => ({ authTime: 1 }), undefined, { issuedHere: true });
    expect(resolved.workload).toEqual({ issuer: 'https://wip.example.com', subject: 'agent-7', entry: 'acme-agents' });
    expect(isAuthPrincipal({ kind: 'machine', sub: 'x', workload: { issuer: 'a' } })).toBe(false);
  });
});
