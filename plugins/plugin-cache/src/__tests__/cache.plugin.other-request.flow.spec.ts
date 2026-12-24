/**
 * What the cache does with a call that names a caller and runs in a request that has one too: in the tool `this.auth` is
 * the caller of the request. The call is cached when both name the same caller, or the request names none.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcpContextStorage,
  FrontMcpInstance,
  LogLevel,
  Tool,
  ToolContext,
  type DirectAuthContext,
  type DirectMcpServer,
} from '@frontmcp/sdk';

import { keyByGrants } from '../cache.key-helpers';
import CachePlugin from '../cache.plugin';
import { type CachePluginOptions } from '../cache.types';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

/** Whom each run of the cached tool was for. */
const ranFor: string[] = [];
/** While set, the cached tool waits for it. */
let hold: Promise<void> | undefined;
/** Whom the next call of `ask_for` names. */
let named: ToolContext['authInfo'] = {};

@Tool({ name: 'get_profile', inputSchema: {}, cache: { ttl: 300 } })
class GetProfileTool extends ToolContext {
  async execute() {
    const owner = this.auth.isAnonymous ? 'nobody' : this.auth.user.sub;
    ranFor.push(owner);
    await hold;
    return { owner };
  }
}

@Tool({ name: 'my_profile', inputSchema: {} })
class MyProfileTool extends ToolContext {
  async execute() {
    return (await this.callTool('get_profile', {})).structuredContent as Record<string, unknown>;
  }
}

/** Names the caller of this request in the next call of `ask_for`. */
@Tool({ name: 'name_me', inputSchema: {} })
class NameMeTool extends ToolContext {
  async execute() {
    named = this.authInfo;
    return { named: true };
  }
}

/** Runs the flow of the cached tool in the caller's request, with the auth info of `named`. */
abstract class AskForTool extends ToolContext {
  protected async askForProfile() {
    const request = { method: 'tools/call' as const, params: { name: 'get_profile', arguments: {} } };
    const ctx = { authInfo: named, internalCall: true };
    const result = await this.scope.runFlowForOutput('tools:call-tool', { request, ctx });
    return result.structuredContent as Record<string, unknown>;
  }
}

@Tool({ name: 'ask_for', inputSchema: {} })
class AskForProfileTool extends AskForTool {
  execute() {
    return this.askForProfile();
  }
}

/** Asks in a request that names nobody. */
@Tool({ name: 'ask_unnamed', inputSchema: {} })
class AskUnnamedTool extends AskForTool {
  async execute() {
    const request = { sessionId: 'unnamed', scopeId: this.scope.id };
    return this.get(FrontMcpContextStorage).run(request, () => this.askForProfile());
  }
}

const caller = (sub: string, extra: Record<string, unknown> = {}): DirectAuthContext => ({
  sessionId: `session-${sub}`,
  token: `token-${sub}`,
  user: { sub },
  extra,
});

describe('CachePlugin: a call that names its caller', () => {
  const servers: DirectMcpServer[] = [];

  async function start(options: Partial<CachePluginOptions> = {}) {
    @App({
      id: 'profile',
      name: 'Profile',
      plugins: [CachePlugin.init({ type: 'memory', ...options } as CachePluginOptions)],
      tools: [GetProfileTool, MyProfileTool, NameMeTool, AskForProfileTool, AskUnnamedTool],
    })
    class ProfileApp {}

    const server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-other-request', version: '1.0.0' },
      apps: [ProfileApp],
      logging: { level: LogLevel.Off },
    });
    servers.push(server);
    const call = async (tool: string, authContext: DirectAuthContext) =>
      (await server.callTool(tool, {}, { authContext })).structuredContent;
    return {
      /** A tool of `sub` asks for the own profile. */
      profile: (sub: string) => call('my_profile', caller(sub)),
      /** `tool` runs in a request of `running`, and names `other`. */
      askFor: async (other: DirectAuthContext, running: DirectAuthContext, tool = 'ask_for') => {
        await call('name_me', other);
        return call(tool, running);
      },
    };
  }

  beforeEach(() => {
    ranFor.length = 0;
    hold = undefined;
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.dispose();
  });

  it('does not wait for a running call of the caller it names', async () => {
    const { profile, askFor } = await start({ singleFlight: true });
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    const running = profile('reader');
    const mixed = askFor(caller('reader'), caller('writer'));
    while (ranFor.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));

    release();

    expect(await Promise.all([running, mixed])).toEqual([{ owner: 'reader' }, { owner: 'writer' }]);
  });

  it('uses the entry every caller shares with `keyByIdentity: false`', async () => {
    const { profile, askFor } = await start({ keyByIdentity: false });

    await askFor(caller('reader'), caller('writer'));
    await askFor(caller('reader'), caller('writer'));
    await profile('reader');

    expect(ranFor).toEqual(['writer']);
  });

  it.each([
    ['its request does', {}, {}],
    ['its request does, which alone knows the tenant', {}, { tenant: 'acme' }],
    ['its request does, which does not know the tenant', { tenant: 'acme' }, {}],
  ])('is cached when it names the caller %s', async (_case, extra, running) => {
    const { askFor } = await start();

    await askFor(caller('writer', extra), caller('writer', running));
    await askFor(caller('writer', extra), caller('writer', running));

    expect(ranFor).toEqual(['writer']);
  });

  it.each([
    ['caller', {}],
    ['caller and grants', { keyBy: keyByGrants }],
  ])('is cached by %s when it names the caller of its request with another token', async (_kind, options) => {
    const { profile, askFor } = await start(options);
    const otherToken = { ...caller('writer'), token: 'token-writer-2' };

    await askFor(caller('writer'), otherToken);
    await profile('writer');
    await askFor(caller('writer'), otherToken);

    expect(ranFor).toEqual(['writer']);
  });

  it('is cached for the caller it names when its request names nobody', async () => {
    const { profile, askFor } = await start();

    await askFor(caller('reader'), caller('writer'), 'ask_unnamed');
    await profile('reader');

    expect(ranFor).toEqual(['reader']);
  });
});
