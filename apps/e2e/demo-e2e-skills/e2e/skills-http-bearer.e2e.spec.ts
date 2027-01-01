/**
 * Skills HTTP `auth: 'bearer'` over a real socket: the issuer's key set is fetched once for many requests, and a token
 * names `jwt.audience`, or without it the server's own address.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, TestServer, TestTokenFactory } from '@frontmcp/testing';

const ISSUER = 'https://idp.example.com';
const AUDIENCE = 'skills-api';

describe('skills HTTP bearer', () => {
  const tokens = new TestTokenFactory({ issuer: ISSUER, audience: AUDIENCE });
  let keyServer: http.Server;
  let jwksUrl: string;
  let keyFetches = 0;

  beforeAll(async () => {
    const jwks = await tokens.getPublicJwks();
    keyServer = http.createServer((_req, res) => {
      keyFetches++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(jwks));
    });
    await new Promise<void>((resolve) => keyServer.listen(0, '127.0.0.1', resolve));
    jwksUrl = `http://127.0.0.1:${(keyServer.address() as AddressInfo).port}/jwks.json`;
  });

  afterAll(async () => {
    await new Promise((resolve) => keyServer.close(resolve));
  });

  function startServer(audience?: string): Promise<TestServer> {
    return TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-skills/src/main-bearer.ts',
      project: 'demo-e2e-skills',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: { SKILLS_JWT_ISSUER: ISSUER, SKILLS_JWKS_URL: jwksUrl, ...(audience && { SKILLS_JWT_AUDIENCE: audience }) },
    });
  }

  const llmTxt = (server: TestServer, token: string) =>
    fetch(`${server.info.baseUrl}/llm.txt`, { headers: { authorization: `Bearer ${token}` } });

  describe('with jwt.audience', () => {
    let server: TestServer;

    beforeAll(async () => {
      server = await startServer(AUDIENCE);
    }, 90000);

    afterAll(async () => {
      await server?.stop();
    });

    it('serves many requests with one fetch of the key set', async () => {
      const token = await tokens.createTestToken({ sub: 'ada' });
      keyFetches = 0;

      const statuses: number[] = [];
      for (let request = 0; request < 3; request++) statuses.push((await llmTxt(server, token)).status);

      expect(statuses).toEqual([200, 200, 200]);
      expect(keyFetches).toBe(1);
    });

    it('refuses a token for another audience', async () => {
      const token = await tokens.createTestToken({ sub: 'ada', aud: 'another-app' });

      expect((await llmTxt(server, token)).status).toBe(401);
    });
  });

  describe('without jwt.audience', () => {
    let server: TestServer;

    beforeAll(async () => {
      server = await startServer();
    }, 90000);

    afterAll(async () => {
      await server?.stop();
    });

    it("serves a token for the server's own address", async () => {
      const token = await tokens.createTestToken({ sub: 'ada', aud: `http://localhost:${server.info.port}` });

      expect((await llmTxt(server, token)).status).toBe(200);
    });

    it('refuses a token for another audience', async () => {
      const token = await tokens.createTestToken({ sub: 'ada' });

      expect((await llmTxt(server, token)).status).toBe(401);
    });
  });
});
