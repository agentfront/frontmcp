/**
 * People auth of a shared server, and of the server a session runs itself: its sessions stay in its own memory and it
 * prints no sign-in token, whatever store and token setting the config gives people auth.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FrontMcpConfigInput, FrontMcpConfigType } from '../../common';
import { bootEmbeddedServer } from '../shared-embedded';
import { sharedHttpOptions, type SharedServerInstance } from '../shared-serve';

const KEPT_IN_MEMORY = { mode: 'loopback-token', store: false, startupToken: 'off' };

describe("a shared server's people auth", () => {
  it.each([
    ['the mode alone', 'loopback-token' as const],
    ['a store and a printed token', { mode: 'loopback-token' as const, store: true, startupToken: 'stderr' as const }],
  ])('keeps sessions in memory and prints no token, given %s, on a socket and on loopback', (_, people) => {
    const http = { auth: { people } } as FrontMcpConfigInput['http'];

    expect(sharedHttpOptions({ socketPath: '/tmp/s.sock' }, http).auth?.people).toEqual(KEPT_IN_MEMORY);
    expect(sharedHttpOptions({ port: 4100 }, http).auth?.people).toEqual(KEPT_IN_MEMORY);
  });

  it('is the same on the server a session runs itself', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-people-auth-'));
    const previousHome = process.env['FRONTMCP_HOME'];
    process.env['FRONTMCP_HOME'] = home;
    const created: FrontMcpConfigType[] = [];
    const create = (parsed: FrontMcpConfigType) => {
      created.push(parsed);
      return { ready: Promise.resolve(), getPrimaryScope: () => undefined, shutdown: async () => undefined };
    };
    try {
      const config = {
        info: { name: 'people-auth-spec', version: '1.0.0' },
        apps: [],
        http: { auth: { people: 'loopback-token' } },
      } as unknown as FrontMcpConfigInput;

      await expect(
        bootEmbeddedServer(
          config,
          { key: 'spec', transport: 'unix' },
          create as unknown as (parsed: FrontMcpConfigType) => SharedServerInstance,
        ),
      ).rejects.toThrow('No scopes initialized');

      expect(created).toHaveLength(1);
      expect(created[0].http?.auth?.people).toEqual(KEPT_IN_MEMORY);
    } finally {
      if (previousHome === undefined) delete process.env['FRONTMCP_HOME'];
      else process.env['FRONTMCP_HOME'] = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
