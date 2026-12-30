/**
 * `publicAccess.resources` and `incrementalAuth.coverAllEntries`: which resources, prompts and completions an anonymous
 * caller, or a caller whose token names some apps, may use. Without them, all; startup then names the setting.
 */
import 'reflect-metadata';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../../scope/scope.instance';

const lines: string[] = [];

@LogTransport({ name: 'lines', description: 'Keeps the lines' })
class Lines extends LogTransportInterface {
  log({ message }: { message: string }): void {
    lines.push(message);
  }
}

@Tool({ name: 'search', inputSchema: {}, ui: { template: () => '<p>Hits</p>', servingMode: 'static' } })
class SearchTool extends ToolContext {
  async execute() {
    return 'hits';
  }
}

@Tool({ name: 'erase', inputSchema: {}, ui: { template: () => '<p>Gone</p>', servingMode: 'static' } })
class EraseTool extends ToolContext {
  async execute() {
    return 'gone';
  }
}

@Resource({ name: 'readme', uri: 'docs://readme' })
class Readme extends ResourceContext {
  async execute() {
    return 'Read me';
  }
}

@Resource({ name: 'payroll', uri: 'hr://payroll' })
class Payroll extends ResourceContext {
  async execute() {
    return 'Rows';
  }
}

@ResourceTemplate({ name: 'item', uriTemplate: 'catalog://{sku}' })
class Item extends ResourceContext<{ sku: string }> {
  async execute(uri: string) {
    return uri;
  }

  skuCompleter() {
    return { values: ['a-1'] };
  }
}

@Prompt({ name: 'greet', arguments: [] })
class Greet extends PromptContext {
  async execute() {
    return { messages: [] };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SearchTool, EraseTool], resources: [Readme, Payroll, Item], prompts: [Greet] })
class DeskApp {}

type Auth = NonNullable<FrontMcpConfigInput['auth']>;

async function serverWith(auth: Auth) {
  lines.length = 0;
  const server = await FrontMcpInstance.createDirect({
    info: { name: 'desk', version: '1' },
    apps: [DeskApp],
    auth,
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [Lines] },
  });
  const scope = server.scope as unknown as Scope;
  /** The answer of a flow to a caller, or the code of its error. */
  const ask = (user?: Record<string, unknown>) => async (flow: string, method: string, params: object) => {
    const authInfo = user ? { token: 't', user, extra: { user } } : {};
    try {
      const answer = await scope.runFlowForOutput(
        flow as never,
        { request: { method, params }, ctx: { authInfo } } as never,
      );
      return answer as unknown;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };
  const calls = (user?: Record<string, unknown>) => {
    const send = ask(user);
    const ref = { type: 'ref/resource', uri: 'catalog://{sku}' };
    return {
      read: (uri: string) => send('resources:read-resource', 'resources/read', { uri }),
      subscribe: (uri: string) => send('resources:subscribe', 'resources/subscribe', { uri }),
      prompt: () => send('prompts:get-prompt', 'prompts/get', { name: 'greet' }),
      complete: () => send('completion:complete', 'completion/complete', { ref, argument: { name: 'sku', value: '' } }),
      list: async () => {
        const { resources } = (await send('resources:list-resources', 'resources/list', {})) as {
          resources: { uri: string }[];
        };
        const { resourceTemplates } = (await send(
          'resources:list-resource-templates',
          'resources/templates/list',
          {},
        )) as {
          resourceTemplates: { uriTemplate: string }[];
        };
        const uris = [...resources.map(({ uri }) => uri), ...resourceTemplates.map(({ uriTemplate }) => uriTemplate)];
        return uris.filter((uri) => !uri.startsWith('ui:')).sort();
      },
    };
  };
  return { calls, dispose: () => server.dispose() };
}

const ALL = ['catalog://{sku}', 'docs://readme', 'hr://payroll'];
const DENIED = 'PUBLIC_ACCESS_DENIED';
const contents = { contents: [expect.anything()] };

describe('publicAccess.resources', () => {
  const tools = ['search'];

  it('left out, keeps every resource open, and startup says so', async () => {
    const { calls, dispose } = await serverWith({ mode: 'public', publicAccess: { tools, rateLimit: 1 } });
    const { read, subscribe, list } = calls();

    expect(await list()).toEqual(ALL);
    for (let count = 0; count < 3; count += 1) expect(await read('hr://payroll')).toMatchObject(contents);
    expect(await subscribe('hr://payroll')).toEqual({});
    expect(lines.filter((line) => line.includes('publicAccess lists tools or prompts and no resources'))).toHaveLength(
      1,
    );
    await dispose();
  });

  it('opens the resources it lists, by URI, URI template or name, to anonymous callers', async () => {
    const resources = ['readme', 'catalog://{sku}'];
    const { calls, dispose } = await serverWith({ mode: 'public', publicAccess: { tools, resources } });
    const { read, subscribe, list, complete } = calls();

    expect(await list()).toEqual(['catalog://{sku}', 'docs://readme']);
    expect(await read('docs://readme')).toMatchObject(contents);
    expect(await read('catalog://a-1')).toMatchObject(contents);
    expect(await read('hr://payroll')).toBe(DENIED);
    expect(await subscribe('docs://readme')).toEqual({});
    expect(await subscribe('hr://payroll')).toBe(DENIED);
    expect(await complete()).toMatchObject({ completion: { values: ['a-1'] } });
    expect(await calls({ sub: 'ada' }).read('hr://payroll')).toMatchObject(contents);
    expect(lines.filter((line) => line.includes('publicAccess'))).toEqual([]);
    await dispose();
  });

  it('gives a widget the access of its tool, and completes no template it leaves out', async () => {
    const { calls, dispose } = await serverWith({ mode: 'public', publicAccess: { tools, resources: [] } });
    const { read, list, complete } = calls();

    expect(await list()).toEqual([]);
    expect(await complete()).toBe(DENIED);
    expect(await read('ui://widget/search.html')).toMatchObject(contents);
    expect(await read('ui://widget/erase.html')).toBe(DENIED);
    await dispose();
  });

  it('counts each read against the rate limit', async () => {
    const { calls, dispose } = await serverWith({ mode: 'public', publicAccess: { resources: 'all', rateLimit: 2 } });
    const { read } = calls();

    expect(await read('hr://payroll')).toMatchObject(contents);
    expect(await read('hr://payroll')).toMatchObject(contents);
    expect(await read('hr://payroll')).toBe('RATE_LIMIT_EXCEEDED');
    await dispose();
  });
});

describe('incrementalAuth.coverAllEntries', () => {
  const local = (coverAllEntries?: boolean): Auth =>
    ({ mode: 'local', incrementalAuth: { enabled: true, coverAllEntries } }) as Auth;
  const withoutDesk = { sub: 'ada', authorized_apps: ['other'] };
  const REQUIRED = 'AUTHORIZATION_REQUIRED';

  it.each([undefined, false])('set to %p, asks for no grant', async (coverAllEntries) => {
    const { calls, dispose } = await serverWith(local(coverAllEntries));
    const { read, prompt, complete } = calls(withoutDesk);

    expect(await read('hr://payroll')).toMatchObject(contents);
    expect(await prompt()).toEqual({ messages: [] });
    expect(await complete()).toMatchObject({ completion: { values: ['a-1'] } });
    const warnings = lines.filter((line) => line.includes('incrementalAuth.coverAllEntries'));
    expect(warnings).toHaveLength(coverAllEntries === undefined ? 1 : 0);
    await dispose();
  });

  it('asks for the grant of the app of a resource and a prompt', async () => {
    const { calls, dispose } = await serverWith(local(true));
    const { read, subscribe, prompt, complete, list } = calls(withoutDesk);

    expect(await read('hr://payroll')).toBe(REQUIRED);
    expect(await read('catalog://a-1')).toBe(REQUIRED);
    expect(await subscribe('hr://payroll')).toBe(REQUIRED);
    expect(await prompt()).toBe(REQUIRED);
    expect(await complete()).toMatchObject({ completion: { values: [] } });
    expect(await list()).toEqual(ALL);

    const granted = calls({ sub: 'ada', authorized_apps: ['desk'] });
    expect(await granted.read('hr://payroll')).toMatchObject(contents);
    expect(await granted.prompt()).toEqual({ messages: [] });
    expect(await granted.complete()).toMatchObject({ completion: { values: ['a-1'] } });
    expect(lines.filter((line) => line.includes('coverAllEntries'))).toEqual([]);
    await dispose();
  });
});
