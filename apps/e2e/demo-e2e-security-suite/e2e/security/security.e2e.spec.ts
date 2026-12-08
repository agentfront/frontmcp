/**
 * Security regression suite: what must never break, whatever changes in the server or its dependencies.
 * Extend it with your own tools' rules (see the frontmcp-security-review skill).
 */
import { expect } from '@frontmcp/testing';

import { startSecuritySuite, type SecuritySuite } from './harness';

describe('Security regressions', () => {
  let suite: SecuritySuite;

  beforeAll(async () => {
    suite = await startSecuritySuite();
  }, 120_000);

  afterAll(async () => {
    await suite?.stop();
  });

  describe('caller isolation', () => {
    it("never shows one user another user's memory", async () => {
      const alice = await suite.connect('alice');
      const bob = await suite.connect('bob');
      try {
        await alice.tools.call('security_write_note', { note: 'alice-private-note' });

        const read = await bob.tools.call('security_read_note', {});

        expect(read.json<{ note: string | null }>().note).toBeNull();
      } finally {
        await alice.disconnect();
        await bob.disconnect();
      }
    });

    it("never serves one user another user's cached answer", async () => {
      const alice = await suite.connect('alice');
      const bob = await suite.connect('bob');
      try {
        const first = await alice.tools.call('security_cached_profile', {});
        const second = await bob.tools.call('security_cached_profile', {});

        expect(second.json<{ subject: string }>().subject).toBe('bob');
        expect(second.json<{ nonce: string }>().nonce).not.toBe(first.json<{ nonce: string }>().nonce);
      } finally {
        await alice.disconnect();
        await bob.disconnect();
      }
    });
  });

  describe('tokens', () => {
    it('refuses an expired token', async () => {
      const token = await suite.tokens.createTestToken({ sub: 'alice', exp: -60 });

      expect((await suite.initializeWith(token)).status).toBe(401);
    });

    it('refuses a token from another issuer', async () => {
      const token = await suite.tokens.createTestToken({ sub: 'alice', iss: 'https://attacker.example.com' });

      expect((await suite.initializeWith(token)).status).toBe(401);
    });

    it('refuses a token for another audience', async () => {
      const token = await suite.tokens.createTestToken({ sub: 'alice', aud: 'https://another-api.example.com' });

      expect((await suite.initializeWith(token)).status).toBe(401);
    });

    it('accepts a valid token', async () => {
      const token = await suite.tokens.createTestToken({ sub: 'alice' });

      expect((await suite.initializeWith(token)).status).toBe(200);
    });
  });

  describe('exposure', () => {
    it('answers a call to an internal tool by name as an unknown tool', async () => {
      const client = await suite.connect('alice');
      try {
        const tools = await client.tools.list();
        const result = await client.tools.call('security_internal_admin', {});

        expect(tools.map((tool) => tool.name)).not.toContain('security_internal_admin');
        expect(result).toBeError(-32602);
      } finally {
        await client.disconnect();
      }
    });

    it('never writes a bearer token to the logs', async () => {
      const token = await suite.tokens.createTestToken({ sub: 'carol' });
      await suite.initializeWith(token);
      const client = await suite.connect('carol', token);
      await client.tools.call('security_read_note', {});
      await client.disconnect();

      const logs = suite.server.getLogs().join('\n');
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(token.split('.')[2]);
    });
  });
});
