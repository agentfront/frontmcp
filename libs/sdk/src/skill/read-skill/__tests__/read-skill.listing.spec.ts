/**
 * What `tools/list` and the instructions say of `read_skill`: each caller reads the names of the skills it may see and
 * of no other, a caller who sees none is not listed the tool, and a change of the skills is a change of the tool list.
 */
import 'reflect-metadata';

import type { JSONRPCMessage } from '@frontmcp/protocol';

import {
  createTestJwtIssuer,
  rpc20260728,
  type Rpc20260728Options,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  Agent,
  AgentContext,
  App,
  FlowHooksOf,
  Plugin,
  Resource,
  ResourceContext,
  Skill,
  Tool,
  ToolContext,
  type AgentLlmAdapter,
  type FlowCtxOf,
  type FrontMcpConfigInput,
  type SkillContent,
  type SkillType,
} from '../../../common';
import type { SkillMetadata } from '../../../common/metadata';
import { buildManifest } from '../../../manifest/build-manifest';
import { ExternalSkillProviderBase } from '../../providers/external-skill.provider';
import { callerAuth, SkillReaderServer } from './read-skill.fixtures';

const ADMINS = { roles: { any: ['admin'] } };
const FilterSkills = FlowHooksOf('skills:filter');

@Skill({ name: 'bake-croissants', description: 'How we make croissants', instructions: 'Laminate.' })
class CroissantsSkill {}

@Skill({ name: 'price-list', description: 'What a cake costs us', instructions: 'Flour: 1.', authorities: ADMINS })
class PriceListSkill {}

@Skill({ name: 'night-shift', description: 'Night work', instructions: 'Lock up.', hideFromDiscovery: true })
class NightShiftSkill {}

@Skill({ name: 'web-page', description: 'For the web page', instructions: 'Hi.', visibility: 'http' })
class HttpOnlySkill {}

@Skill({ name: 'agent-notes', description: 'Agent work', instructions: 'Hi.', availableWhen: { surface: ['agent'] } })
class AgentNotesSkill {}

@Skill({ name: 'acme-menu', description: 'The menu of acme', instructions: 'Rye.', tags: ['tenant:acme'] })
class AcmeMenuSkill {}

@Skill({ name: 'globex-menu', description: 'The menu of globex', instructions: 'Oat.', tags: ['tenant:globex'] })
class GlobexMenuSkill {}

@Tool({ name: 'mix', inputSchema: {} })
class MixTool extends ToolContext {
  async execute() {
    return { mixed: true };
  }
}

let isFilterBroken = false;

/** Keeps a tenant's skills from every other tenant. */
@Plugin({ name: 'tenants' })
class TenantsPlugin {
  @FilterSkills.Did('filterSkills')
  async keepOwn(flowCtx: FlowCtxOf<'skills:filter'>) {
    if (isFilterBroken) throw new Error('the tenant store is down');
    const authInfo = flowCtx.rawInput as { ctx?: { authInfo?: { extra?: { user?: { tenant?: string } } } } };
    const tenant = authInfo.ctx?.authInfo?.extra?.user?.tenant;
    const { skills } = flowCtx.state;
    flowCtx.state.set(
      'skills',
      (skills ?? []).filter(({ metadata }) => (metadata.tags ?? []).every((tag) => tag === `tenant:${tenant}`)),
    );
  }
}

const ALL_SKILLS = [
  CroissantsSkill,
  PriceListSkill,
  NightShiftSkill,
  HttpOnlySkill,
  AgentNotesSkill,
  AcmeMenuSkill,
  GlobexMenuSkill,
];

function bakery(
  app: { skills?: SkillType[]; tools?: unknown[]; agents?: unknown[]; plugins?: unknown[] } = {},
  extra: Partial<FrontMcpConfigInput> = {},
): FrontMcpConfigInput {
  @App({
    id: 'bakery',
    name: 'Bakery',
    skills: ALL_SKILLS,
    tools: [MixTool],
    plugins: [TenantsPlugin],
    ...app,
  } as never)
  class BakeryApp {}
  return {
    info: { name: 'bakery', version: '1.0.0' },
    apps: [BakeryApp],
    authorities: { claimsMapping: { roles: 'roles' } },
    skillsConfig: { tool: true },
    ...extra,
  } as FrontMcpConfigInput;
}

@App({ id: 'open-bakery', name: 'Open bakery', skills: [CroissantsSkill] })
class OpenBakeryApp {}

const servers: SkillReaderServer[] = [];

async function start(config: FrontMcpConfigInput): Promise<SkillReaderServer> {
  const server = await SkillReaderServer.start(config);
  servers.push(server);
  return server;
}

afterEach(async () => {
  isFilterBroken = false;
  for (const server of servers.splice(0)) await server.stop();
});

const content = (name: string, extra: Partial<SkillContent> = {}): SkillContent => ({
  id: name,
  name,
  description: `The ${name} skill`,
  instructions: `Do ${name}.`,
  tools: [],
  ...extra,
});

describe('read_skill in tools/list', () => {
  it('is not there without the option', async () => {
    const server = await start(bakery({}, { skillsConfig: {} }));
    const client = await server.connect();

    expect((await client.listTools()).map(({ name }) => name)).toEqual(['mix']);
    await expect(client.read('bake-croissants')).rejects.toThrow('read_skill');
  });

  it('is a read-only tool with a name and an optional file', async () => {
    const tool = await (await (await start(bakery())).connect()).readSkillTool();

    expect(tool?.annotations).toEqual({ readOnlyHint: true });
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: { name: { type: 'string' }, file: { type: 'string', default: 'SKILL.md' } },
      required: ['name'],
    });
  });

  it('names the skills this caller may see, and no other', async () => {
    const server = await start(bakery());
    const describedTo = async (sub: string, claims: Record<string, unknown>) =>
      (await (await server.connect(callerAuth(sub, claims))).readSkillTool())?.description ?? '';
    const base =
      "Read one of this server's skills: how a task is done here. When a skill fits the task, read it before you " +
      'start, then read the files its text links to.\n\n' +
      'Available skills (read one by name with the `read_skill` tool):\n\n' +
      '- **bake-croissants**: How we make croissants';

    const [acme, globex, admin, acmeAgain] = await Promise.all([
      describedTo('ann', { tenant: 'acme' }),
      describedTo('gus', { tenant: 'globex' }),
      describedTo('owner', { roles: ['admin'] }),
      describedTo('ann', { tenant: 'acme' }),
    ]);

    expect(acme).toBe(`${base}\n- **acme-menu**: The menu of acme`);
    expect(acmeAgain).toBe(acme);
    expect(globex).toBe(`${base}\n- **globex-menu**: The menu of globex`);
    expect(admin).toBe(`${base}\n- **price-list**: What a cake costs us`);
  });

  it('keeps the skills out of the tool itself, which every caller shares', async () => {
    const server = await start(bakery());
    await (await server.connect(callerAuth('ann', { tenant: 'acme' }))).listTools();

    const [tool] = server.scope.tools.getTools(true).filter(({ name }) => name === 'read_skill');
    expect(tool.metadata.description).not.toMatch(/menu|croissants/);
  });

  it('is not listed to a caller who may see no skill, and names none in its refusal', async () => {
    const server = await start(bakery({ skills: [PriceListSkill, NightShiftSkill, HttpOnlySkill] }));
    const client = await server.connect(callerAuth('baker'));

    expect((await client.listTools()).map(({ name }) => name)).toEqual(['mix']);
    expect(await client.read('price-list')).toBe('No skill is named "price-list". There is no skill you can read.');
    expect(await (await server.connect(callerAuth('owner', { roles: ['admin'] }))).readSkillTool()).toBeDefined();
  });

  it('is not listed while the skills of the caller can not be told; the other tools are', async () => {
    const client = await (await start(bakery())).connect();
    isFilterBroken = true;

    expect((await client.listTools()).map(({ name }) => name)).toEqual(['mix']);
  });

  it('caps the skills it names, and says how to get the rest', async () => {
    const server = await start(bakery());
    for (let index = 0; index < 100; index++) {
      const description = `Number ${index} ${'x'.repeat(400)}`;
      await server.scope.skills.registerSkillContent(content(`skill-${index}`, { description }));
    }
    const client = await server.connect();
    const description = (await client.readSkillTool())?.description ?? '';

    expect(description.length).toBeLessThan(16_500);
    expect(description).toContain('`read_skill` answers an unknown name with the names of all');
    expect(description).not.toContain('skill-99');
    expect(await client.read('?')).toContain('skill-99');
  });

  it('follows skills registered and removed at runtime, and announces the changed list', async () => {
    const server = await start(bakery({ skills: [] }));
    const client = await server.connect();
    const announced = countListChanges(client.raw);
    expect(await client.readSkillTool()).toBeUndefined();

    await server.scope.skills.registerSkillContent(content('yeast'));
    await until(() => announced() === 1);
    expect((await client.readSkillTool())?.description).toContain('- **yeast**: The yeast skill');

    await server.scope.skills.unregisterSkill('yeast');
    await until(() => announced() === 2);
    expect(await client.readSkillTool()).toBeUndefined();
  });

  it('names the skills a read-only external provider lists, under the same rules', async () => {
    const stored = [
      content('stored-notes'),
      content('stored-admin', { authorities: ADMINS } as never),
      content('stored-hidden', { hideFromDiscovery: true } as never),
      content('stored-http', { visibility: 'http' } as never),
    ];
    const externalProvider = new StoredSkillsProvider(stored);
    const server = await start(bakery({ skills: [] }, { skillsConfig: { tool: true, externalProvider } }));
    const client = await server.connect();
    const description = (await client.readSkillTool())?.description;

    expect(description).toContain('- **stored-notes**: The stored-notes skill');
    expect(description).not.toMatch(/stored-(admin|hidden|http)/);
    expect(await client.read('stored-notes')).toContain('Do stored-notes.');
    expect(await client.read('stored-admin')).toContain('No skill is named "stored-admin".');
    expect(await client.read('stored-notes', 'references/a.md')).toContain('has no file');
  });
});

describe('read_skill for an anonymous 2026-07-28 caller', () => {
  it("is marked private, so no shared cache gives one caller's skills to another", async () => {
    const list = async (config: FrontMcpConfigInput) =>
      (await rpc20260728((await start(config)).fetchServer.handler, 'tools/list')).message.result;
    const app = { skills: [CroissantsSkill], plugins: [] };
    const open = { authorities: undefined };

    expect(await list(bakery(app, { ...open, skillsConfig: {} }))).toMatchObject({ cacheScope: 'public' });
    expect(await list(bakery(app, open))).toMatchObject({ cacheScope: 'private' });
  });

  it('needs an entry in publicAccess.tools, and follows the rules of the caller of each request', async () => {
    const idp = await createTestJwtIssuer('http://127.0.0.1:9');
    const withTools = (tools: string[]) =>
      bakery({}, {
        auth: {
          mode: 'transparent',
          provider: idp.issuer,
          requireAudience: false,
          providerConfig: { jwks: idp.jwks },
          allowAnonymous: true,
          publicAccess: { tools, prompts: [], resources: [] },
        },
      } as unknown as Partial<FrontMcpConfigInput>);
    const namesOf = async (server: SkillReaderServer, options: Rpc20260728Options = {}) => {
      const { message } = await rpc20260728(server.fetchServer.handler, 'tools/list', {}, options);
      return JSON.stringify(message.result?.['tools']);
    };
    const closed = await start(withTools(['mix']));
    const open = await start(withTools(['read_skill']));
    const headers = { authorization: `Bearer ${await idp.sign({ roles: ['admin'] }, 'owner')}` };

    expect(await namesOf(closed)).not.toContain('read_skill');
    expect(await namesOf(open)).toContain('bake-croissants');
    expect(await namesOf(open)).not.toContain('price-list');
    expect(await namesOf(open, { headers })).toContain('price-list');
    const read = { name: 'read_skill', arguments: { name: 'price-list' } };
    const readBy = async (options: Rpc20260728Options) =>
      JSON.stringify((await rpc20260728(open.fetchServer.handler, 'tools/call', read, options)).message);
    expect(await readBy({ headers })).toContain('Flour: 1.');
    expect(await readBy({})).toContain('No skill is named');
  });
});

describe("a resource of the server's own at a skill:// address", () => {
  @Resource({ name: 'vendor-guide', uri: 'skill://vendor-guide/SKILL.md' })
  class VendorGuideResource extends ResourceContext {
    async execute(uri: string) {
      return { contents: [{ uri, text: 'For partners.' }] };
    }
  }

  it.each([
    ['on a server without skills', []],
    ['on a server with skills', [CroissantsSkill]],
  ])('gives an anonymous caller no more than resources/read (%s)', async (_label, skills) => {
    @App({ id: 'vendors', name: 'Vendors', skills, resources: [VendorGuideResource] })
    class VendorsApp {}
    const publicAccess = { tools: ['read_skill'], prompts: [], resources: [] };
    const auth = { mode: 'public', publicAccess } as unknown as FrontMcpConfigInput['auth'];
    const { fetchServer } = await start(bakery({}, { auth, authorities: undefined, apps: [VendorsApp] }));
    const answer = async (method: string, params: Record<string, unknown>) =>
      JSON.stringify((await rpc20260728(fetchServer.handler, method, params)).message);

    const asResource = await answer('resources/read', { uri: 'skill://vendor-guide/SKILL.md' });
    const byTool = await answer('tools/call', { name: 'read_skill', arguments: { name: 'vendor-guide' } });

    expect(byTool.includes('For partners.')).toBe(asResource.includes('For partners.'));
    if (skills.length === 0) expect(byTool).toContain('No skill is named');
  });
});

describe('read_skill under publicAccess.rateLimit', () => {
  it('counts a read once', async () => {
    const auth = { mode: 'public', publicAccess: { rateLimit: 2 } } as FrontMcpConfigInput['auth'];
    const server = await start(bakery({}, { auth, authorities: undefined, apps: [OpenBakeryApp] }));
    const read = async () => {
      const params = { name: 'read_skill', arguments: { name: 'bake-croissants' } };
      return JSON.stringify((await rpc20260728(server.fetchServer.handler, 'tools/call', params)).message);
    };

    expect(await read()).toContain('Laminate.');
    expect(await read()).toContain('Laminate.');
    expect((await read()).toLowerCase()).toContain('rate limit');
  });
});

describe('the instructions with skillsConfig.tool', () => {
  const instructionsOf = async (skillsConfig: FrontMcpConfigInput['skillsConfig']) => {
    const server = await start(bakery({}, { skillsConfig }));
    const { message } = await rpc20260728(server.fetchServer.handler, 'server/discover');
    return message.result?.['instructions'];
  };

  it.each([{}, { mcpResources: false }])('send the model to the tool (%j)', async (options) => {
    expect(await instructionsOf({ tool: true, ...options })).toBe(
      'This server has 1 skill: before a task, read the one that fits it with the `read_skill` tool.',
    );
    expect(await instructionsOf({ tool: true, injectInstructions: 'append', ...options })).toBe(
      'Available skills (read one by name with the `read_skill` tool):\n\n- **bake-croissants**: How we make croissants',
    );
  });
});

describe('a tool of the server named read_skill', () => {
  @Tool({ name: 'read_skill', inputSchema: {} })
  class OwnReadSkillTool extends ToolContext {
    async execute() {
      return {};
    }
  }

  @Tool({ name: 'named_later', inputSchema: {} })
  class NamedLaterTool extends ToolContext {
    async execute() {
      return 'from the page';
    }
  }

  @Tool({ name: 'open_page', aliases: ['read_skill'], inputSchema: {} })
  class AliasedTool extends ToolContext {
    async execute() {
      return {};
    }
  }

  @Plugin({ name: 'pages', tools: [OwnReadSkillTool] })
  class PagesPlugin {}

  it.each([
    ['of an app', { tools: [OwnReadSkillTool] }, 'the app "bakery"'],
    ['by its alias', { tools: [AliasedTool] }, 'the app "bakery"'],
    ['of a plugin', { plugins: [PagesPlugin] }, 'the plugin'],
  ])('stops the start (%s)', async (_label, app, owner) => {
    const started = SkillReaderServer.start(bakery(app));

    await expect(started).rejects.toThrow(/skillsConfig\.tool adds a tool named "read_skill".*Rename that tool/);
    await expect(started).rejects.toThrow(owner);
  });

  it('stops the start for a lazy app too', async () => {
    @App({ id: 'pages', name: 'Pages', tools: [OwnReadSkillTool] })
    class PagesApp {}
    const config = bakery();
    const pages = { id: 'pages', name: 'Pages', lazy: async () => ({ PagesApp }) };
    const withLazyApp = { ...config, apps: [...(config.apps ?? []), pages] } as FrontMcpConfigInput;

    await expect(SkillReaderServer.start(withLazyApp)).rejects.toThrow(
      'skillsConfig.tool adds a tool named "read_skill"',
    );
  });

  it('refuses a lazy app that brings it when it loads, after a manifest that did not list it', async () => {
    @App({ id: 'pages', name: 'Pages', tools: [NamedLaterTool] })
    class PagesApp {}
    @App({ id: 'pages', name: 'Pages', tools: [NamedLaterTool, OwnReadSkillTool] })
    class ChangedPagesApp {}
    const withPages = (app: unknown, extra: Partial<FrontMcpConfigInput> = {}) => {
      const config = bakery({}, extra);
      const pages = { id: 'pages', name: 'Pages', lazy: async () => ({ app }) };
      return { ...config, apps: [...(config.apps ?? []), pages] } as FrontMcpConfigInput;
    };
    const manifest = await buildManifest(withPages(PagesApp));
    const server = await start(withPages(ChangedPagesApp, { manifest }));
    const client = await server.connect();

    const answer = await client.call('named_later', {}).catch((error: Error) => ({ error: error.message }));

    expect(JSON.stringify(answer)).not.toContain('from the page');
    expect(await client.read('bake-croissants')).toContain('Laminate.');
  });

  it('is served as before without the option', async () => {
    const server = await start(bakery({ tools: [OwnReadSkillTool] }, { skillsConfig: {} }));

    expect(await (await server.connect()).readSkillTool()).toMatchObject({ name: 'read_skill' });
  });
});

describe('read_skill in a strict skill session', () => {
  it('is refused as any tool the active skill does not list', async () => {
    const server = await start(bakery());
    const active = content('active', { tools: [{ name: 'mix', purpose: 'Mix' }] });
    const loaded = { skill: active, availableTools: ['mix'], missingTools: [], isComplete: true };
    const sessions = server.scope.skillSession;
    if (!sessions) throw new Error('a scope with skills has a session manager');

    const { message } = await sessions.runWithSession('strict', async () => {
      sessions.activateSkill('active', active, loaded, { policyMode: 'strict' });
      const params = { name: 'read_skill', arguments: { name: 'bake-croissants' } };
      return rpc20260728(server.fetchServer.handler, 'tools/call', params);
    });

    expect(JSON.stringify(message)).not.toContain('Laminate.');
  });
});

describe('an agent whose model reads a skill', () => {
  it('reads the skills its caller may read, and no other', async () => {
    const answers: string[] = [];
    let wanted = '';
    const readingModel: AgentLlmAdapter = {
      completion: async ({ messages }) => {
        const answer = messages.find(({ role }) => role === 'tool')?.content;
        if (answer == null) {
          const toolCalls = [{ id: 'c1', name: 'read_skill', arguments: { name: wanted } }];
          return { content: null, finishReason: 'tool_calls', toolCalls };
        }
        answers.push(String(answer));
        return { content: '{}', finishReason: 'stop' };
      },
    };

    @Agent({
      name: 'helper',
      description: 'Helps',
      inputSchema: {},
      llm: { adapter: readingModel },
      execution: { inheritParentTools: true },
    })
    class HelperAgent extends AgentContext {}

    const server = await start(bakery({ agents: [HelperAgent] }));
    const baker = await server.connect(callerAuth('baker'));
    const admin = await server.connect(callerAuth('owner', { roles: ['admin'] }));
    for (const [client, name] of [
      [baker, 'agent-notes'],
      [baker, 'price-list'],
      [admin, 'price-list'],
    ] as const) {
      wanted = name;
      await client.call('invoke_helper', {});
    }

    expect(answers[0]).toContain('Hi.');
    expect(answers[1]).toContain('No skill is named');
    expect(answers[1]).not.toContain('Flour');
    expect(answers[2]).toContain('Flour: 1.');
  });
});

/** A read-only store of skills. */
class StoredSkillsProvider extends ExternalSkillProviderBase {
  constructor(private readonly stored: SkillContent[]) {
    super({ mode: 'read-only' });
  }
  protected async fetchSkill(skillId: string): Promise<SkillContent | null> {
    return this.stored.find(({ id }) => id === skillId) ?? null;
  }
  protected async fetchSkills(): Promise<SkillContent[]> {
    return this.stored;
  }
  protected async searchExternal() {
    return [];
  }
  protected async upsertSkill(): Promise<void> {
    return undefined;
  }
  protected async deleteSkill(): Promise<void> {
    return undefined;
  }
  protected async countExternal(): Promise<number> {
    return this.stored.length;
  }
  protected async existsExternal(skillId: string): Promise<boolean> {
    return this.stored.some(({ id }) => id === skillId);
  }
  protected override skillToMetadata(stored: SkillContent): SkillMetadata {
    return { ...stored } as unknown as SkillMetadata;
  }
}

function countListChanges(client: unknown): () => number {
  const { transport } = client as { transport: { onmessage?: (message: JSONRPCMessage) => void } };
  const deliver = transport.onmessage;
  let count = 0;
  transport.onmessage = (message) => {
    if ((message as { method?: string }).method === 'notifications/tools/list_changed') count++;
    deliver?.(message);
  };
  return () => count;
}

async function until(isTrue: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!isTrue()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
