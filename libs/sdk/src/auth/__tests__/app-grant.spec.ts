/** The app an entry belongs to, and the grant of it (`authorized_apps`) a caller's token carries. */
import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  Agent,
  AgentContext,
  App,
  Job,
  JobContext,
  Plugin,
  Prompt,
  PromptContext,
  ProviderScope,
  Resource,
  ResourceContext,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '../../common';
import { AuthorizationRequiredError } from '../../errors';
import type { Scope } from '../../scope/scope.instance';
import { appIdOfEntry, appNotGrantedError, assertAppGranted, isAppGranted } from '../app-grant';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

const AUDIENCE = 'http://127.0.0.1:8';

function resourceOf(name: string) {
  @Resource({ name, uri: `${name}://page` })
  class PageResource extends ResourceContext {
    async execute(uri: string) {
      return { contents: [{ uri, text: `${name} page` }] };
    }
  }
  return PageResource;
}

@Prompt({ name: 'guide-greeting', arguments: [] })
class GreetingPrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'Hello' } }] };
  }
}

@Job({ name: 'guide-index', inputSchema: {}, outputSchema: {} })
class IndexJob extends JobContext {
  async execute() {
    return {};
  }
}

@Plugin({ name: 'glossary', resources: [resourceOf('glossary')] })
class GlossaryPlugin {}

@Tool({ name: 'look_up', inputSchema: {} })
class LookUpTool extends ToolContext {
  async execute() {
    return { found: 'a term' };
  }
}

/** Calls `look_up`, then answers what the tool said. */
const lookUpModel = {
  completion: async ({ messages }: { messages: Array<{ role: string; content: string | null }> }) => {
    const last = messages[messages.length - 1];
    if (last.role === 'tool') return { content: last.content, finishReason: 'stop' as const };
    return {
      content: null,
      finishReason: 'tool_calls' as const,
      toolCalls: [{ id: '1', name: 'look_up', arguments: {} }],
    };
  },
};

@Agent({ name: 'librarian', description: 'Finds terms', llm: { adapter: lookUpModel }, tools: [LookUpTool] })
class LibrarianAgent extends AgentContext {}

/** Which app an entry that both apps register runs in. */
class AppLabel {
  constructor(readonly label: string) {}
}

const labelOf = (label: string) => ({
  name: `${label}-label`,
  provide: AppLabel,
  scope: ProviderScope.GLOBAL,
  useValue: new AppLabel(label),
});

@Resource({ name: 'hours', uri: 'both://hours' })
class HoursResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: `hours of the ${this.get(AppLabel).label}` }] };
  }
}

@Prompt({ name: 'both-greeting', arguments: [] })
class BothGreetingPrompt extends PromptContext {
  async execute() {
    const text = `Welcome to the ${this.get(AppLabel).label}`;
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
  }
}

@Skill({ name: 'both-manners', description: 'How to answer', instructions: 'Answer in one sentence' })
class MannersSkill extends SkillContext {}

const inBothApps = { resources: [HoursResource], prompts: [BothGreetingPrompt], skills: [MannersSkill] };

@App({
  id: 'guide',
  name: 'Guide',
  providers: [labelOf('guide')],
  resources: [resourceOf('guide'), ...inBothApps.resources],
  prompts: [GreetingPrompt, ...inBothApps.prompts],
  skills: inBothApps.skills,
  jobs: [IndexJob],
  agents: [LibrarianAgent],
  plugins: [GlossaryPlugin],
})
class GuideApp {}

@App({
  id: 'desk',
  name: 'Desk',
  providers: [labelOf('desk')],
  resources: [resourceOf('desk'), ...inBothApps.resources],
  prompts: inBothApps.prompts,
  skills: inBothApps.skills,
})
class DeskApp {}

describe('the grant of an app', () => {
  let scope: Scope;
  let send: (apps: string[], method: string, params: Record<string, unknown>) => ReturnType<typeof rpc20260728>;
  let server: Awaited<ReturnType<typeof createTestFetchServer>>;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'app-grants', version: '1.0.0' },
      apps: [GuideApp, DeskApp],
      resources: [resourceOf('shared')],
      auth: { mode: 'local', expectedAudience: AUDIENCE, incrementalAuth: { enabled: true } },
    } as unknown as FrontMcpConfigInput);
    scope = server.instance.getScopes()[0] as Scope;
    const auth = scope.auth as unknown as LocalPrimaryAuth;
    const issuer = auth.issuerFor({ headers: { host: 'localhost' }, protocol: 'http', path: '/', url: '/' } as never);
    send = async (authorizedAppIds, method, params) => {
      const token = await auth.signAccessToken({ sub: 'ada' }, ['read'], AUDIENCE, { authorizedAppIds }, issuer);
      return rpc20260728(server.handler, method, params, { headers: { authorization: `Bearer ${token}` } });
    };
  });

  afterAll(() => disposeServers([server]));

  const appOfResource = (uri: string) => {
    const resource = scope.resources.findResourceForUri(uri)?.instance;
    if (!resource) throw new Error(`no resource answers ${uri}`);
    return appIdOfEntry(scope, resource, scope.resources.lineageOf(resource));
  };

  it('names the app of an entry, of its plugin too, and none for one the server declares', () => {
    expect(['guide://page', 'glossary://page', 'desk://page', 'shared://page'].map(appOfResource)).toEqual([
      'guide',
      'guide',
      'desk',
      undefined,
    ]);
  });

  it('names the app of a job by the providers the job is built on', () => {
    const job = scope.jobs?.findByName('guide-index');
    if (!job) throw new Error('the job is not registered');

    expect(appIdOfEntry(scope, job)).toBe('guide');
  });

  it('is the apps the token names; an entry outside every app needs none', () => {
    const ada = { token: 'token', user: { sub: 'ada', authorized_apps: ['guide'] } };

    expect(['guide', 'desk', undefined].map((appId) => isAppGranted(scope, appId, ada))).toEqual([true, false, true]);
    expect(isAppGranted(scope, 'guide', { token: 'token', user: { sub: 'ada' } })).toBe(false);
    expect(isAppGranted(scope, 'guide', undefined)).toBe(true);
  });

  it('refuses with the page that authorizes the app', () => {
    const ada = { token: 'token', user: { iss: 'http://127.0.0.1:8', sub: 'ada', authorized_apps: ['guide'] } };
    const refusal = (): AuthorizationRequiredError => {
      try {
        assertAppGranted(scope, 'desk', 'desk-page', ada);
      } catch (error) {
        if (error instanceof AuthorizationRequiredError) return error;
      }
      throw new Error('the grant was not asked for');
    };

    expect(refusal().authUrl).toMatch(/\/oauth\/authorize\?app=desk&tool=desk-page&ticket=/);
    expect(() => assertAppGranted(scope, 'guide', 'guide-page', ada)).not.toThrow();
  });

  it.each<[string, Record<string, unknown>]>([
    ['an ID-JAG', { id_jag: { iss: 'https://acme.idp.example', entry: 'entry-1' } }],
    ['a WAG', { gty: 'urn:ietf:params:oauth:grant-profile:wag' }],
  ])('refuses the token of %s without a page: its entry says which apps it has', (_case, named) => {
    const user = { iss: 'http://127.0.0.1:8', sub: 'ada', authorized_apps: ['guide'], ...named };
    for (const caller of [{ user }, { extra: { user } }]) {
      const refusal = appNotGrantedError(scope, { appId: 'desk', entryName: 'desk-page' }, caller as never);

      expect(refusal.authUrl).toBeUndefined();
      expect(refusal.message).toBe(
        "desk-page can't be used: the app desk is not granted to this account. " +
          "Your organization's administrator decides which apps it can use.",
      );
    }
  });

  it('is not asked for a tool that belongs to no app: the job tools, and the own tools of an agent', async () => {
    const run = await send(['guide'], 'tools/call', { name: 'execute_job', arguments: { name: 'guide-index' } });
    const answer = await send(['guide'], 'tools/call', { name: 'invoke_librarian', arguments: { message: 'a term?' } });

    expect(run.message.result?.['structuredContent']).toMatchObject({ state: 'completed' });
    expect(JSON.stringify(answer.message.result)).toContain('a term');
  });

  it('picks the registration of an entry that several apps have', async () => {
    const both = (apps: string[]) =>
      Promise.all([
        send(apps, 'resources/read', { uri: 'both://hours' }),
        send(apps, 'prompts/get', { name: 'both-greeting', arguments: {} }),
        send(apps, 'frontmcp/skills/load', { skillIds: ['both-manners'] }),
      ]).then((answers) => JSON.stringify(answers.map(({ message }) => message.result ?? message.error)));

    expect(await both(['desk'])).toMatch(/hours of the desk.*Welcome to the desk.*Answer in one sentence/);
    expect(await both(['desk', 'guide'])).toMatch(/hours of the guide.*Welcome to the guide.*Answer in one sentence/);
  });

  it('is asked for a resource and a prompt as it is for a tool', async () => {
    const read = await send(['guide'], 'resources/read', { uri: 'guide://page' });
    const shared = await send(['guide'], 'resources/read', { uri: 'shared://page' });
    const missing = await send(['desk'], 'prompts/get', { name: 'guide-greeting', arguments: {} });

    expect(JSON.stringify([read.message.result, shared.message.result])).toMatch(/guide page.*shared page/);
    expect(missing.message.error?.data).toMatchObject({
      code: 'AUTHORIZATION_REQUIRED',
      app: 'guide',
      tool: 'guide-greeting',
      authUrl: expect.stringContaining('/oauth/authorize?app=guide'),
    });
  });
});
