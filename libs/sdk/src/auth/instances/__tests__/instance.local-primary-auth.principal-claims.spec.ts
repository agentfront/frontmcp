import 'reflect-metadata';

import { detectPrincipal } from '@frontmcp/auth';
import { base64urlDecode } from '@frontmcp/utils';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

function decodeJwt(jwt: string): Record<string, unknown> {
  const [, payloadB64] = jwt.split('.');
  return JSON.parse(new TextDecoder().decode(base64urlDecode(payloadB64))) as Record<string, unknown>;
}

async function makeAuth() {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn().mockReturnThis(),
  };
  const activeScope = {
    logger,
    metadata: { http: { port: 3001 } },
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

const PERSON = 'person-1';
const MACHINE_LOOKING_CLAIMS = { gty: 'client_credentials', idtyp: 'app', client_id: PERSON, azp: PERSON };

describe('LocalPrimaryAuth.signAccessToken and verifier claims', () => {
  it('drops the claims that tell a person from a machine by default (BC2-007)', async () => {
    const { auth, logger } = await makeAuth();

    const token = await auth.signAccessToken({ sub: PERSON }, ['read'], undefined, {
      customClaims: { ...MACHINE_LOOKING_CLAIMS, tenantId: 'acme' },
    });
    const payload = decodeJwt(token);

    expect(payload).not.toHaveProperty('gty');
    expect(payload).not.toHaveProperty('client_id');
    expect(payload['tenantId']).toBe('acme');
    expect(detectPrincipal(payload).kind).toBe('person');
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('to tell a person from a machine'));
  });
});
