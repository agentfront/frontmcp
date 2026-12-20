/**
 * E2E: what a channels server says at startup. A webhook channel without `auth` or `verify` is named as accepting
 * any sender (one with `auth` is not), and a server with `auth.tenant` is told every channel message goes to every
 * subscribed session.
 */
import { expect, test } from '@frontmcp/testing';

const FROM_ANY_SENDER = 'from any sender';
const WHATEVER_ITS_TENANT = 'whatever its tenant';

test.describe('Channels server startup warnings', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  test('names each webhook channel that accepts any sender', async ({ server }) => {
    const anySender = server.getLogs().filter((line) => line.includes(FROM_ANY_SENDER));

    expect(anySender.some((line) => line.includes('/hooks/deploy'))).toBe(true);
    expect(anySender.some((line) => line.includes('/hooks/tickets'))).toBe(true);
    expect(anySender.some((line) => line.includes('/hooks/signed-deploy'))).toBe(false);
  });

  test('says nothing about tenants on a server without auth.tenant', async ({ server }) => {
    expect(server.getLogs().some((line) => line.includes(WHATEVER_ITS_TENANT))).toBe(false);
  });
});

test.describe('Channels server with auth.tenant', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/tenant.main.ts',
    project: 'demo-e2e-channels',
  });

  test('warns that every channel message goes to every subscribed session', async ({ server }) => {
    const tenantWarnings = server.getLogs().filter((line) => line.includes(WHATEVER_ITS_TENANT));

    expect(tenantWarnings).toHaveLength(1);
    expect(tenantWarnings[0]).toContain('auth.tenant');
  });
});
