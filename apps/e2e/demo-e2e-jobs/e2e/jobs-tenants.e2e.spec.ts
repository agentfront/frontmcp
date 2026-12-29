/**
 * E2E: with `auth.tenant`, a job run and a workflow registered at runtime belong to the tenant of the caller who started or
 * registered them. The same user (same issuer and `sub`) signed in under another tenant cannot read, cancel, update or
 * remove them.
 */
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://auth.jobs-e2e.test';

describe('Jobs with auth.tenant E2E', () => {
  let server: TestServer;
  let signIn: (tenant: string) => Promise<string>;
  const clients: McpTestClient[] = [];

  async function clientAt(tenant: string): Promise<McpTestClient> {
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token: await signIn(tenant) },
    }).buildAndConnect();
    clients.push(client);
    return client;
  }

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (tenant) =>
      new SignJWT({ org_id: tenant })
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(ISSUER)
        .setSubject('nour')
        .setIssuedAt()
        .setExpirationTime('30m')
        .sign(privateKey);
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-jobs/src/main.tenants.ts',
      project: 'demo-e2e-jobs',
      env: { JOBS_E2E_ISSUER: ISSUER, JOBS_E2E_JWKS: JSON.stringify({ keys: [jwk] }) },
      startupTimeout: 60_000,
    });
  }, 90_000);

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)));
    await server?.stop();
  });

  it('keeps a run to the tenant that started it', async () => {
    const acme = await clientAt('acme');
    const globex = await clientAt('globex');
    const started = await acme.tools.call('execute_job', { name: 'open', input: { value: 'x' }, background: true });
    const runId = (started.json() as { runId: string }).runId;
    expect(runId).toEqual(expect.any(String));

    expect((await globex.tools.call('get_job_status', { runId })).isError).toBe(true);
    expect((await globex.tools.call('cancel_job', { runId })).isError).toBe(true);

    const own = await acme.tools.call('get_job_status', { runId });
    expect(own.isError).toBeFalsy();
  });

  it('keeps a workflow registered at runtime to the tenant that registered it', async () => {
    const acme = await clientAt('acme');
    const globex = await clientAt('globex');
    const registered = await acme.tools.call('register_workflow', {
      name: 'acme-note',
      steps: [{ id: 'one', jobName: 'open', input: { value: 'acme' } }],
    });
    expect(registered.isError).toBeFalsy();

    for (const tool of ['execute_workflow', 'update_workflow', 'remove_workflow']) {
      expect(await globex.tools.call(tool, { name: 'acme-note' })).toBeError('JOB_NOT_AUTHORIZED');
    }

    expect((await acme.tools.call('remove_workflow', { name: 'acme-note' })).isError).toBeFalsy();
  });
});
