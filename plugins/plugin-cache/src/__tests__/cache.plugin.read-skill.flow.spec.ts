/**
 * The cache plugin keeps no answer of `read_skill` (`skillsConfig.tool`), also when a pattern matches the tool and
 * answers are shared between callers: a skill may be one caller's, and may be withdrawn at any time.
 */
import 'reflect-metadata';

import { App, FrontMcpInstance, LogLevel, skill, type DirectMcpServer } from '@frontmcp/sdk';

import CachePlugin from '../cache.plugin';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

const margins = skill({
  name: 'margin-policy',
  description: 'What we earn',
  instructions: 'Half of it.',
  authorities: { roles: { any: ['admin'] } },
});

@App({
  id: 'shop',
  name: 'Shop',
  skills: [margins],
  plugins: [CachePlugin.init({ type: 'memory', toolPatterns: ['*'], keyByIdentity: false })],
})
class ShopApp {}

const callerWith = (roles: string[]) => ({
  authContext: { sessionId: 'shared', user: { sub: 'someone', roles } },
});

describe('CachePlugin and read_skill', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-read-skill', version: '1.0.0' },
      apps: [ShopApp],
      plugins: [CachePlugin.init({ type: 'memory', toolPatterns: ['*'], keyByIdentity: false })],
      authorities: { claimsMapping: { roles: 'roles' } },
      skillsConfig: { tool: true },
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(() => server.dispose());

  it("never gives one caller's skill to another", async () => {
    const read = async (roles: string[]) =>
      JSON.stringify(await server.callTool('read_skill', { name: 'margin-policy' }, callerWith(roles)));

    expect(await read(['admin'])).toContain('Half of it.');
    expect(await read(['clerk'])).toContain('No skill is named');
    expect(await read(['admin'])).toContain('Half of it.');
  });
});
