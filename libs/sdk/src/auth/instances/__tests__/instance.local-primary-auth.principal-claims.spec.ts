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

// The notice is given once per process, so the flag-on test runs first and sees none.
const PERSON = 'person-1';
const MACHINE_LOOKING_CLAIMS = { gty: 'client_credentials', idtyp: 'app', client_id: PERSON, azp: PERSON };

function principalNotices(logger: { warn: jest.Mock }): string[] {
  return logger.warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes('to tell a person from a machine'));
}

describe('LocalPrimaryAuth.signAccessToken passes future.reservedClaims to the verifier claims', () => {
  it('drops the claims that tell a person from a machine when the flag is on', async () => {
    const { auth, logger } = await makeAuth({ reservedClaims: true });

    const token = await auth.signAccessToken({ sub: PERSON }, ['read'], undefined, {
      customClaims: { ...MACHINE_LOOKING_CLAIMS, tenantId: 'acme' },
    });
    const payload = decodeJwt(token);

    expect(payload).not.toHaveProperty('gty');
    expect(payload).not.toHaveProperty('client_id');
    expect(payload['tenantId']).toBe('acme');
    expect(detectPrincipal(payload).kind).toBe('person');
    expect(principalNotices(logger)).toEqual([]);
  });

  it('keeps them and gives the notice to its logger when the flag is off', async () => {
    const { auth, logger } = await makeAuth();

    const token = await auth.signAccessToken({ sub: PERSON }, ['read'], undefined, {
      customClaims: { gty: 'client_credentials', tenantId: 'acme' },
    });

    expect(decodeJwt(token)).toMatchObject({ gty: 'client_credentials', tenantId: 'acme' });
    expect(principalNotices(logger)).toEqual([expect.stringContaining('returned the claim "gty"')]);
  });
});
