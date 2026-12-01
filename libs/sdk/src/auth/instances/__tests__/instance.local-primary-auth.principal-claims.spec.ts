import 'reflect-metadata';

import { detectPrincipal } from '@frontmcp/auth';
import { base64urlDecode } from '@frontmcp/utils';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

function decodeJwt(jwt: string): Record<string, unknown> {
  const [, payloadB64] = jwt.split('.');
  return JSON.parse(new TextDecoder().decode(base64urlDecode(payloadB64))) as Record<string, unknown>;
}

async function makeAuth(future?: { reservedClaims?: boolean }) {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn().mockReturnThis(),
  };
  const activeScope = {
    logger,
    metadata: { http: { port: 3001 }, future },
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  const providers = {
    getActiveScope: () => activeScope,
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
  const scope = { fullPath: '', onDispose: jest.fn() } as never;
  const auth = new LocalPrimaryAuth(scope, providers, { mode: 'local' } as never);
  await auth.ready;
  return { auth, logger };
}

// The notice is given once per process, so the flag-on tests run first and see none.
const PERSON = 'person-1';
const MACHINE_LOOKING_CLAIMS = { gty: 'client_credentials', idtyp: 'app', client_id: PERSON, azp: PERSON };

function principalNotices(logger: { warn: jest.Mock }): string[] {
  return logger.warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes('to tell a person from a machine'));
}

describe('LocalPrimaryAuth.signAccessToken with future.reservedClaims', () => {
  it('drops the claims that tell a person from a machine, so a person stays a person', async () => {
    const { auth, logger } = await makeAuth({ reservedClaims: true });

    const token = await auth.signAccessToken({ sub: PERSON }, ['read'], undefined, {
      customClaims: { ...MACHINE_LOOKING_CLAIMS, cid: PERSON, appid: PERSON, tenantId: 'acme' },
    });
    const payload = decodeJwt(token);

    for (const claim of ['gty', 'idtyp', 'client_id', 'azp', 'cid', 'appid']) {
      expect(payload[claim]).toBeUndefined();
    }
    expect(payload['tenantId']).toBe('acme');
    expect(detectPrincipal(payload).kind).toBe('person');
    expect(principalNotices(logger)).toEqual([]);
  });
});

describe('LocalPrimaryAuth.signAccessToken without future.reservedClaims', () => {
  it('gives no notice for verifier claims FrontMCP does not read to tell a person from a machine', async () => {
    const { auth, logger } = await makeAuth();

    await auth.signAccessToken({ sub: PERSON }, ['read'], undefined, { customClaims: { tenantId: 'acme' } });

    expect(principalNotices(logger)).toEqual([]);
  });

  it('keeps the claims as before and names the ones returned in a notice given once per process', async () => {
    const first = await makeAuth();
    const second = await makeAuth();

    const token = await first.auth.signAccessToken({ sub: PERSON }, ['read'], undefined, {
      customClaims: { gty: 'client_credentials', client_id: PERSON, tenantId: 'acme' },
    });
    await first.auth.signAccessToken({ sub: PERSON }, ['read'], undefined, { customClaims: MACHINE_LOOKING_CLAIMS });
    await second.auth.signAccessToken({ sub: PERSON }, ['read'], undefined, { customClaims: { idtyp: 'app' } });

    expect(decodeJwt(token)).toMatchObject({ gty: 'client_credentials', client_id: PERSON, tenantId: 'acme' });
    expect(principalNotices(first.logger)).toEqual([
      'auth.authenticate returned the claims "gty" and "client_id". ' +
        'FrontMCP reads gty and client_id to tell a person from a machine. ' +
        'From 2.0 it sets them itself and drops them from verifier claims. ' +
        'Set future: { reservedClaims: true } in @FrontMcp to do that now.',
    ]);
    expect(principalNotices(second.logger)).toEqual([]);
  });
});
