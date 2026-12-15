/**
 * E2E: two instances share a WAG registry on one SQLite token-storage file. A disabled entry stops new grants and
 * the tokens issued for it on the other instance.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, type TestServer } from '@frontmcp/testing';

import {
  afterStaleness,
  grant,
  mcpStatus,
  personToken,
  platformKey,
  redeemAt,
  registry,
  startServer,
  WIP,
  type PlatformKey,
} from './wag-registry.fixture';

describe('WAG registry across two instances on SQLite', () => {
  const folder = mkdtempSync(join(tmpdir(), 'wag-registry-'));
  const env = { SQLITE_PATH: join(folder, 'tokens.db') };
  let first: TestServer | undefined;
  let second: TestServer | undefined;
  let key: PlatformKey;
  let rootToken: string;

  beforeAll(async () => {
    key = await platformKey();
    first = await startServer(env);
    second = await startServer(env);
    rootToken = await personToken('root', { roles: ['registry-admin'] });
  }, 180000);

  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  it('refuses, on the other instance, a new grant and an issued token once the entry is disabled', async () => {
    const added = await registry(first, rootToken, {
      op: 'add',
      entry: { id: 'platform', issuer: WIP, jwks: { keys: [key.jwk] } },
    });
    expect(added.message).toBeUndefined();

    const issued = await redeemAt(second, await grant(key));
    expect(issued.status).toBe(200);
    const token = String(issued.body['access_token']);
    expect(await mcpStatus(second, token)).toBe(200);

    expect((await registry(first, rootToken, { op: 'disable', id: 'platform' })).result).toMatchObject({
      status: 'disabled',
    });
    await afterStaleness();

    expect((await redeemAt(second, await grant(key))).body['error']).toBe('invalid_grant');
    expect(await mcpStatus(second, token)).toBe(401);
  });
});
