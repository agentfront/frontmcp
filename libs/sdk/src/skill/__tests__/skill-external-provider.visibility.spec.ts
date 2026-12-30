/**
 * Skills a read-only external provider serves follow the visibility rules every other skill follows, on every
 * surface: their `authorities`, `availableWhen` and `hideFromDiscovery`, and the `skills:filter` flow.
 */
import 'reflect-metadata';

import type { AuthInfo } from '@frontmcp/protocol';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient, type RawJsonRpcReply } from '../../__test-utils__/helpers/raw-session-client';
import { App, FlowHooksOf, Plugin, skill, type FlowCtxOf } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import type { SkillMetadata } from '../../common/metadata';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer } from '../../transport/in-memory-server';
import { ExternalSkillProviderBase } from '../providers/external-skill.provider';

const ADMIN = { roles: { any: ['admin'] } };

const served = (name: string, extra: Record<string, unknown> = {}): SkillContent =>
  ({ id: name, name, description: `${name} skill`, instructions: `Use ${name}.`, tools: [], ...extra }) as SkillContent;

const SERVED = [
  served('open-notes'),
  served('flagged-notes'),
  served('agent-notes', { availableWhen: { surface: ['agent'] } }),
  served('admin-notes', { authorities: ADMIN }),
  served('hidden-notes', { hideFromDiscovery: true }),
];

/** A read-only store whose skills carry the visibility metadata they were saved with. */
class StoredSkillsProvider extends ExternalSkillProviderBase {
  protected async fetchSkill(skillId: string): Promise<SkillContent | null> {
    return SERVED.find((stored) => stored.id === skillId) ?? null;
  }
  protected async fetchSkills(): Promise<SkillContent[]> {
    return SERVED;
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
    return SERVED.length;
  }
  protected async existsExternal(skillId: string): Promise<boolean> {
    return SERVED.some((stored) => stored.id === skillId);
  }
  protected override skillToMetadata(stored: SkillContent): SkillMetadata {
    return { ...stored } as unknown as SkillMetadata;
  }
}

const FilterSkillsHook = FlowHooksOf('skills:filter');

/** Drops `flagged-notes` for every caller, as a feature flag that is off does. */
@Plugin({ name: 'flags' })
class FlagsPlugin {
  @FilterSkillsHook.Did('filterSkills')
  filterSkills(flowCtx: FlowCtxOf<'skills:filter'>) {
    const { skills } = flowCtx.state;
    flowCtx.state.set(
      'skills',
      (skills ?? []).filter((entry) => entry.metadata.name !== 'flagged-notes'),
    );
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  skills: [skill({ name: 'local-notes', description: 'Local', instructions: 'Local.' })],
  plugins: [FlagsPlugin],
})
class DeskApp {}

const callerAuth = (roles: string[]) =>
  ({
    token: 'token',
    clientId: 'client',
    scopes: [],
    extra: { user: { sub: roles.join('-'), roles } },
  }) as unknown as AuthInfo;

describe('skills served by an external provider', () => {
  let server: TestFetchServer;
  let viewer: RawSessionClient;
  let admin: RawSessionClient;
  const closers: Array<() => Promise<void>> = [];

  async function session(roles: string[]): Promise<RawSessionClient> {
    const inMemory = await createInMemoryServer(server.instance.getScopes()[0] as Scope, {
      authInfo: callerAuth(roles),
    });
    closers.push(inMemory.close);
    const client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    return client;
  }

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'external-visibility', version: '1.0.0' },
      apps: [DeskApp],
      authorities: { claimsMapping: { roles: 'roles' } },
      skillsConfig: { externalProvider: new StoredSkillsProvider({ mode: 'read-only' }) },
    } as Parameters<typeof createTestFetchServer>[0]);
    viewer = await session(['viewer']);
    admin = await session(['admin']);
  });

  afterAll(async () => {
    for (const close of closers) await close();
    await (server.instance.getScopes()[0] as Scope).dispose();
  });

  const namesListed = async (client: RawSessionClient, params: Record<string, unknown> = {}) =>
    ((await client.request('skills/list', params)).result?.['skills'] as Array<{ name: string }>)
      .map((listed) => listed.name)
      .sort();

  /** A reply's error without the skill it names, so two answers compare by what they reveal. */
  const errorFor = (reply: RawJsonRpcReply, name: string) => {
    expect(reply.error).toEqual(expect.objectContaining({ code: expect.any(Number) }));
    return { code: reply.error?.code, message: reply.error?.message.split(name).join('<skill>') };
  };

  it('lists only the skills the caller may see, as a registered skill is listed', async () => {
    // With a read-only provider, skills/list lists the provider's skills
    expect(await namesListed(viewer)).toEqual(['open-notes']);
    expect(await namesListed(admin)).toEqual(['admin-notes', 'open-notes']);
    expect(await namesListed(admin, { includeHidden: true })).toEqual(['admin-notes', 'hidden-notes', 'open-notes']);
  });

  it('indexes only the skills the caller may see in skill://index.json', async () => {
    const reply = await viewer.request('resources/read', { uri: 'skill://index.json' });
    const index = JSON.parse((reply.result?.['contents'] as Array<{ text: string }>)[0].text) as {
      skills: Array<{ name?: string }>;
    };

    expect(
      index.skills
        .map((entry) => entry.name)
        .filter(Boolean)
        .sort(),
    ).toEqual(['local-notes', 'open-notes']);
  });

  it.each(['flagged-notes', 'agent-notes', 'admin-notes'])(
    'answers skills/get for %s as for an unknown skill, to a caller who may not see it',
    async (name) => {
      const reply = await viewer.request('skills/get', { uri: `skill://${name}/SKILL.md` });
      const unknown = await viewer.request('skills/get', { uri: 'skill://no-such-notes/SKILL.md' });

      expect(errorFor(reply, name)).toEqual(errorFor(unknown, 'no-such-notes'));
    },
  );

  it('gets a skill to a caller who may see it, hidden ones included', async () => {
    for (const name of ['admin-notes', 'hidden-notes']) {
      const reply = await admin.request('skills/get', { uri: `skill://${name}/SKILL.md` });
      expect(reply.result?.['skill']).toMatchObject({ uri: `skill://${name}/SKILL.md` });
    }
  });

  it("reads a skill's SKILL.md with the answers a registered skill gives", async () => {
    const read = (client: RawSessionClient, name: string) =>
      client.request('resources/read', { uri: `skill://${name}/SKILL.md` });

    expect((await read(viewer, 'open-notes')).error).toBeUndefined();
    expect((await read(viewer, 'flagged-notes')).error?.code).toBe(-32002);
    expect((await read(viewer, 'agent-notes')).error?.code).toBe(-32002);
    expect((await read(viewer, 'admin-notes')).error?.code).toBe(-32003);
    expect((await read(admin, 'admin-notes')).error).toBeUndefined();
  });

  it('loads only the skills the caller may see with skills/load', async () => {
    const loaded = await viewer.request('skills/load', { skillIds: ['open-notes', 'flagged-notes', 'agent-notes'] });
    const denied = await viewer.request('skills/load', { skillIds: ['admin-notes'] });

    expect((loaded.result?.['skills'] as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['open-notes']);
    expect(denied.error?.code).toBe(-32003);
    expect((await admin.request('skills/load', { skillIds: ['admin-notes'] })).error).toBeUndefined();
  });
});

describe('skills of an external provider on a server without `authorities`', () => {
  it('are served over HTTP where they have no rule, and one with a rule is not found', async () => {
    const { handler } = await createTestFetchServer({
      info: { name: 'external-without-authorities', version: '1.0.0' },
      apps: [DeskApp],
      skillsConfig: { enabled: true, externalProvider: new StoredSkillsProvider({ mode: 'read-only' }) },
    });
    const get = (id: string) => handler(new Request(`http://localhost/skills/${id}`));

    expect((await get('open-notes')).status).toBe(200);
    expect((await get('admin-notes')).status).toBe(404);
  });
});
