/**
 * The SEP-2640 surfaces gate a skill exactly as the listing does: its `authorities`, the `skills:filter` flow and
 * its `availableWhen`. A caller who may not see a skill learns no more of it than in 1.15.0: `skills/get` answers
 * as for an unknown URI, a hidden skill's files read as not found, and a listed skill keeps today's codes.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient, type RawJsonRpcReply } from '../../../__test-utils__/helpers/raw-session-client';
import { App, FlowHooksOf, Plugin, Skill, type FlowCtxOf } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer, type CreateInMemoryServerOptions } from '../../../transport/in-memory-server';

const ADMIN = { roles: { any: ['admin'] } };
const FilterSkillsHook = FlowHooksOf('skills:filter');

/** Drops `flagged-skill` for every caller, as a feature flag that is off does. */
@Plugin({ name: 'flags' })
class FlagsPlugin {
  @FilterSkillsHook.Did('filterSkills')
  filterSkills(flowCtx: FlowCtxOf<'skills:filter'>) {
    const { skills } = flowCtx.state;
    flowCtx.state.set(
      'skills',
      (skills ?? []).filter((skill) => !['flagged-skill', 'Flagged bundle'].includes(skill.metadata.name)),
    );
  }
}

@Skill({ id: 'ops-id', name: 'ops-runbook', description: 'Runbook', instructions: 'Break glass.', authorities: ADMIN })
class OpsRunbookSkill {}

@Skill({ name: 'flagged-skill', description: 'Behind a flag', instructions: 'Flagged steps.' })
class FlaggedSkill {}

@Skill({
  name: 'agent-only',
  description: 'Agents only',
  instructions: 'Agent steps.',
  availableWhen: { surface: ['agent'] },
})
class AgentOnlySkill {}

async function config() {
  const references = await mkdtemp(joinPath(tmpdir(), 'hidden-refs-'));
  await mkdir(references, { recursive: true });
  await writeFile(joinPath(references, 'keys.md'), '# Keys');

  @Skill({
    id: 'secret-id',
    name: 'secret-ops',
    description: 'Hidden admin skill',
    instructions: 'Rotate the keys.',
    hideFromDiscovery: true,
    authorities: ADMIN,
    resources: { references },
  })
  class SecretOpsSkill {}

  // Hidden, and its instructions file is gone: loading it fails
  @Skill({
    name: 'broken-secret',
    description: 'Hidden admin skill that fails to load',
    instructions: { file: joinPath(references, 'no-such-instructions.md') },
    hideFromDiscovery: true,
    authorities: ADMIN,
  })
  class BrokenSecretSkill {}

  @App({
    id: 'desk',
    name: 'Desk',
    skills: [OpsRunbookSkill, SecretOpsSkill, BrokenSecretSkill, FlaggedSkill, AgentOnlySkill],
    plugins: [FlagsPlugin],
  })
  class DeskApp {}
  return {
    info: { name: 'skills-authorization', version: '1.0.0' },
    apps: [DeskApp],
    authorities: { claimsMapping: { roles: 'roles' } },
  };
}

const callerAuth = (roles: string[]): CreateInMemoryServerOptions['authInfo'] => ({
  token: 'token',
  clientId: 'client',
  scopes: [],
  extra: { user: { sub: roles.join('-') || 'nobody', roles } },
});

/** The error a reply carries, which it must carry: a negative test passes only on an error. */
function errorOf(reply: RawJsonRpcReply): NonNullable<RawJsonRpcReply['error']> {
  expect(reply.error).toEqual(expect.objectContaining({ code: expect.any(Number), message: expect.any(String) }));
  return reply.error as NonNullable<RawJsonRpcReply['error']>;
}

/** An error without the URI it names, so two answers compare by what they reveal. */
const withoutUri = (reply: RawJsonRpcReply, uri: string) => {
  const { code, message } = errorOf(reply);
  return { code, message: message.split(uri).join('<uri>') };
};

describe('SEP-2640 surfaces gate skills as the listing does', () => {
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
    server = await createTestFetchServer(await config());
    // A runtime skill whose name breaks the Agent Skills rules, published as skill://flagged-bundle/SKILL.md
    await (server.instance.getScopes()[0] as Scope).skills.registerSkillContent({
      id: 'flagged_bundle',
      name: 'Flagged bundle',
      description: 'Bundle behind a flag',
      instructions: 'Bundle steps.',
      tools: [],
    });
    viewer = await session(['viewer']);
    admin = await session(['admin']);
  });

  afterAll(async () => {
    for (const close of closers) await close();
    await (server.instance.getScopes()[0] as Scope).dispose();
  });

  const listedUris = async (client: RawSessionClient) =>
    ((await client.request('skills/list', {})).result?.['skills'] as Array<{ uri?: string }>).map((skill) => skill.uri);

  it('lists none of them to a caller who may not see them', async () => {
    expect(await listedUris(viewer)).toEqual([]);
    expect(await listedUris(admin)).toEqual(['skill://ops-runbook/SKILL.md']);
  });

  it.each([
    ['an authority-gated skill', 'skill://ops-runbook/SKILL.md'],
    ['a hidden authority-gated skill', 'skill://secret-ops/SKILL.md'],
    ['a skill skills:filter drops', 'skill://flagged-skill/SKILL.md'],
    ['a skill availableWhen keeps off MCP', 'skill://agent-only/SKILL.md'],
  ])('skills/get answers %s as an unknown URI', async (_case, uri) => {
    const missing = 'skill://no-such-skill/SKILL.md';

    expect(withoutUri(await viewer.request('skills/get', { uri }), uri)).toEqual(
      withoutUri(await viewer.request('skills/get', { uri: missing }), missing),
    );
  });

  it('skills/get serves an authority-gated skill, listed or hidden, to a caller it is for', async () => {
    for (const uri of ['skill://ops-runbook/SKILL.md', 'skill://secret-ops/SKILL.md']) {
      expect((await admin.request('skills/get', { uri })).result?.['skill']).toMatchObject({ uri });
    }
    expect((await admin.request('skills/get', { uri: 'skill://flagged-skill/SKILL.md' })).error?.code).toBe(-32602);
  });

  it("reads a hidden skill's files as not found for a caller it is not for, as 1.15.0 did for everyone", async () => {
    for (const file of ['SKILL.md', 'references/keys.md']) {
      const hidden = await viewer.request('resources/read', { uri: `skill://secret-ops/${file}` });
      const missing = await viewer.request('resources/read', { uri: `skill://no-such-skill/${file}` });
      const shown = (reply: RawJsonRpcReply) => {
        const error = errorOf(reply);
        // The id, time and (development only) stack differ for every answer; the rest must not
        return JSON.stringify({
          ...error,
          data: { ...(error.data as object), errorId: undefined, timestamp: undefined, stack: undefined },
        });
      };
      expect(shown(hidden)).toBe(shown(missing).split('no-such-skill').join('secret-ops'));
      expect((await admin.request('resources/read', { uri: `skill://secret-ops/${file}` })).error).toBeUndefined();
    }
  });

  it('answers a hidden skill that fails to load as an unknown one, to a caller it is not for', async () => {
    const hidden = await viewer.request('resources/read', { uri: 'skill://broken-secret/SKILL.md' });
    const missing = await viewer.request('resources/read', { uri: 'skill://no-such-skill/SKILL.md' });

    expect(withoutUri(hidden, 'skill://broken-secret/SKILL.md')).toEqual(
      withoutUri(missing, 'skill://no-such-skill/SKILL.md'),
    );
  });

  it.each([
    'skill://ops-runbook',
    'skill://secret-ops',
    'skill://secret-ops/references',
    'skill://flagged-skill',
    'skill://agent-only',
  ])('resources/directory/read answers %s as an unknown directory to a caller who may not see it', async (uri) => {
    const missing = 'skill://no-such-skill';

    expect(withoutUri(await viewer.request('resources/directory/read', { uri }), uri)).toEqual(
      withoutUri(await viewer.request('resources/directory/read', { uri: missing }), missing),
    );
  });

  it('resources/directory/read lists an authority-gated skill, listed or hidden, to a caller it is for', async () => {
    for (const uri of ['skill://ops-runbook', 'skill://secret-ops/references']) {
      const reply = await admin.request('resources/directory/read', { uri });
      expect(reply.error).toBeUndefined();
      expect(reply.result?.['resources']).toEqual(
        expect.arrayContaining([expect.objectContaining({ uri: expect.any(String) })]),
      );
    }
  });

  describe('deprecated alias URIs', () => {
    it("answer an authority-gated skill's id-form alias as its own URI does", async () => {
      const alias = await viewer.request('resources/read', { uri: 'skill://ops-id/SKILL.md' });
      const own = await viewer.request('resources/read', { uri: 'skill://ops-runbook/SKILL.md' });

      expect(alias.error?.code).toBe(-32003);
      expect(alias.error?.code).toBe(own.error?.code);
      expect((await admin.request('resources/read', { uri: 'skill://ops-id/SKILL.md' })).error).toBeUndefined();
    });

    it("read a hidden skill's alias as not found for a caller it is not for", async () => {
      const alias = await viewer.request('resources/read', { uri: 'skill://secret-id/SKILL.md' });
      const missing = await viewer.request('resources/read', { uri: 'skill://no-such-skill/SKILL.md' });

      expect(withoutUri(alias, 'skill://secret-id/SKILL.md')).toEqual(
        withoutUri(missing, 'skill://no-such-skill/SKILL.md'),
      );
      expect((await admin.request('resources/read', { uri: 'skill://secret-id/SKILL.md' })).error).toBeUndefined();
    });

    it.each([
      'skill://Flagged%20bundle/SKILL.md',
      'skill://flagged_bundle/SKILL.md',
      'skill://flagged-bundle/SKILL.md',
    ])('read %s of a runtime skill skills:filter drops as not found', async (uri) => {
      expect((await admin.request('resources/read', { uri })).error?.code).toBe(-32002);
    });

    it('are refused by skills/get, as an unknown URI is', async () => {
      for (const uri of ['skill://ops-id/SKILL.md', 'skill://secret-id/SKILL.md']) {
        expect((await admin.request('skills/get', { uri })).error?.code).toBe(-32602);
      }
    });
  });

  it('keeps the codes reads of listed skills answer today', async () => {
    const denied = await viewer.request('resources/read', { uri: 'skill://ops-runbook/SKILL.md' });
    const filtered = await viewer.request('resources/read', { uri: 'skill://flagged-skill/SKILL.md' });
    const offSurface = await viewer.request('resources/read', { uri: 'skill://agent-only/SKILL.md' });

    expect(denied.error?.code).toBe(-32003);
    expect(filtered.error?.code).toBe(-32002);
    expect(offSurface.error?.code).toBe(-32002);
  });
});
