/**
 * Skills HTTP `auth: 'bearer'`: the issuer's key set is fetched once and kept across requests, and a startup warning
 * names a configuration without `jwt.audience`.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Skill,
  SkillContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { describeBearerWithoutAudience } from '../auth/skill-http-auth';

const ISSUER = 'https://idp.example.com';
const AUDIENCE = 'skills-api';
const NOTE = "skillsConfig.auth is 'bearer' with no jwt.audience";

@Skill({ name: 'guide', description: 'Onboarding guide', instructions: 'Guide steps.' })
class GuideSkill extends SkillContext {}

@App({ id: 'guides', name: 'Guides', skills: [GuideSkill] })
class GuidesApp {}

const logLines: string[] = [];

/** Keeps what the server logs at startup. */
@LogTransport({ name: 'SkillsBearerCapture', description: 'Captures log lines' })
class CaptureLogTransport extends LogTransportInterface {
  log(record: LogRecord): void {
    logLines.push(record.message);
  }
}

const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

function serve(jwt: Record<string, unknown>): Promise<TestFetchServer> {
  logLines.length = 0;
  return createTestFetchServer({
    info: { name: 'skills-bearer', version: '1.0.0' },
    apps: [GuidesApp],
    logging: { level: LogLevel.Info, enableConsole: false, transports: [CaptureLogTransport] },
    skillsConfig: { enabled: true, auth: 'bearer', jwt },
  } as unknown as FrontMcpConfigInput).then((server) => {
    servers.push(server);
    return server;
  });
}

describe('skills HTTP bearer key set', () => {
  let keyServer: http.Server;
  let jwksUrl: string;
  let keyFetches = 0;
  let privateKey: CryptoKey;

  beforeAll(async () => {
    const keys = await generateKeyPair('RS256');
    privateKey = keys.privateKey as CryptoKey;
    const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'kid-1', alg: 'RS256', use: 'sig' } as JWK;
    keyServer = http.createServer((_req, res) => {
      keyFetches++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [publicJwk] }));
    });
    await new Promise<void>((resolve) => keyServer.listen(0, '127.0.0.1', resolve));
    jwksUrl = `http://127.0.0.1:${(keyServer.address() as AddressInfo).port}/jwks.json`;
  });

  afterAll(async () => {
    await new Promise((resolve) => keyServer.close(resolve));
  });

  it('fetches the keys once for many requests', async () => {
    const server = await serve({ issuer: ISSUER, audience: AUDIENCE, jwksUrl });
    const token = await new SignJWT({ sub: 'ada' })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('1h')
      .sign(privateKey);
    keyFetches = 0;

    const statuses: number[] = [];
    for (let request = 0; request < 3; request++) {
      const response = await server.handler(
        new Request('http://localhost/llm.txt', { headers: { authorization: `Bearer ${token}` } }),
      );
      statuses.push(response.status);
    }

    expect(statuses).toEqual([200, 200, 200]);
    expect(keyFetches).toBe(1);
  });
});

describe('the startup warning for bearer without an audience', () => {
  it('names the missing audience', async () => {
    await serve({ issuer: ISSUER });

    const lines = logLines.filter((line) => line.includes(NOTE));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Set skillsConfig.jwt.audience');
  });

  it('stays quiet with an audience', async () => {
    await serve({ issuer: ISSUER, audience: AUDIENCE });

    expect(logLines.filter((line) => line.includes(NOTE))).toEqual([]);
  });

  it.each([
    ['inherit', { auth: 'inherit' }],
    ['api-key', { auth: 'api-key', apiKeys: ['key'] }],
    ['public', { auth: 'public' }],
    ['no skills config', undefined],
  ])('stays quiet for %s', (_label, config) => {
    expect(describeBearerWithoutAudience(config as never)).toBeUndefined();
  });
});
