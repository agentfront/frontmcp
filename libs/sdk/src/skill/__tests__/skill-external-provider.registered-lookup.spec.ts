/** The read-only external provider lookup serves only the provider's skills, never a registered one. */
import 'reflect-metadata';

import type { AuthInfo } from '@frontmcp/protocol';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient, type RawJsonRpcReply } from '../../__test-utils__/helpers/raw-session-client';
import { App, skill } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer } from '../../transport/in-memory-server';
import { ExternalSkillProviderBase } from '../providers/external-skill.provider';

/** A `skill://` read the caller may not have answers as an unknown skill does (SEP-2640: invalid params). */
const NOT_SERVED = -32602;

const RUNBOOK_TEXT = 'Runbook steps for administrators.';
const PLAYBOOK_TEXT = 'Playbook steps for agents.';
const LEDGER_TEXT = 'Ledger steps for administrators.';
const VAULT_TEXT = 'Vault steps for administrators.';

const OPEN_NOTES: SkillContent = {
  id: 'open-notes',
  name: 'open-notes',
  description: 'open-notes skill',
  instructions: 'Use open-notes.',
  tools: [],
};

/** A stored copy that carries a registered skill's id under another name. */
const COPIED_NOTES: SkillContent = { ...OPEN_NOTES, id: 'runbook_1', name: 'copied-notes', instructions: RUNBOOK_TEXT };

const STORED = [OPEN_NOTES, COPIED_NOTES];

/** A read-only store with a skill of its own and a copy of a registered one. */
class StoredSkillsProvider extends ExternalSkillProviderBase {
  protected async fetchSkill(skillId: string): Promise<SkillContent | null> {
    return STORED.find((stored) => stored.id === skillId || stored.name === skillId) ?? null;
  }
  protected async fetchSkills(): Promise<SkillContent[]> {
    return STORED;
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
    return STORED.length;
  }
  protected async existsExternal(skillId: string): Promise<boolean> {
    return STORED.some((stored) => stored.id === skillId);
  }
}

const ADMIN = { roles: { any: ['admin'] } };

@App({
  id: 'desk',
  name: 'Desk',
  skills: [
    skill({
      id: 'runbook_1',
      name: 'runbook',
      description: 'Runbook',
      instructions: RUNBOOK_TEXT,
      skillPath: ['acme', 'runbook'],
      authorities: ADMIN,
    }),
    skill({
      id: 'playbook_1',
      name: 'playbook',
      description: 'Playbook',
      instructions: PLAYBOOK_TEXT,
      skillPath: ['acme', 'playbook'],
      availableWhen: { surface: ['agent'] },
    }),
    skill({ name: 'ledger', description: 'Ledger', instructions: LEDGER_TEXT, authorities: ADMIN }),
  ],
})
class DeskApp {}

const callerAuth = (roles: string[]) =>
  ({
    token: 'token',
    clientId: 'client',
    scopes: [],
    extra: { user: { sub: roles.join('-'), roles } },
  }) as unknown as AuthInfo;

const readUri = (client: RawSessionClient, uri: string) => client.request('resources/read', { uri });
const textOf = (reply: RawJsonRpcReply) =>
  (reply.result?.['contents'] as Array<{ text: string }> | undefined)?.[0].text;

/** The `SKILL.md` URIs `skills/list` gives the caller, across its pages. */
async function listedSkillUris(client: RawSessionClient): Promise<string[]> {
  const uris: string[] = [];
  let cursor: string | undefined;
  do {
    const reply = await client.request('skills/list', cursor ? { cursor } : {});
    if (!reply.result) throw new Error(`skills/list failed: ${JSON.stringify(reply.error)}`);
    const page = reply.result as { skills: Array<{ uri: string }>; nextCursor?: string };
    uris.push(...page.skills.map((entry) => entry.uri));
    cursor = page.nextCursor;
  } while (cursor);
  return uris;
}

describe('external provider lookup of registered skills', () => {
  let server: TestFetchServer;
  let viewer: RawSessionClient;
  let admin: RawSessionClient;
  let qualifiedNames: Record<string, string>;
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
      info: { name: 'external-lookup', version: '1.0.0' },
      apps: [DeskApp],
      skills: [skill({ name: 'vault', description: 'Vault', instructions: VAULT_TEXT, authorities: ADMIN })],
      authorities: { claimsMapping: { roles: 'roles' } },
      skillsConfig: { externalProvider: new StoredSkillsProvider({ mode: 'read-only' }) },
    } as unknown as Parameters<typeof createTestFetchServer>[0]);
    const registry = (server.instance.getScopes()[0] as Scope).skills;
    qualifiedNames = Object.fromEntries(
      ['runbook_1', 'playbook_1', 'ledger', 'vault'].map((id) => {
        const entry = registry.findByName(id);
        if (!entry) throw new Error(`skill ${id} is not registered`);
        const lineage = registry.lineageOf(entry);
        if (!lineage) throw new Error(`skill ${id} has no lineage`);
        return [id, `${lineage.map((o) => `${o.kind}:${o.id}`).join('/')}:${id}`];
      }),
    );
    viewer = await session(['viewer']);
    admin = await session(['admin']);
  });

  afterAll(async () => {
    for (const close of closers) await close();
    await (server.instance.getScopes()[0] as Scope).dispose();
  });

  it('keeps the canonical answers for a registered skill', async () => {
    expect((await readUri(viewer, 'skill://acme/runbook/SKILL.md')).error?.code).toBe(NOT_SERVED);
    expect((await readUri(viewer, 'skill://acme/playbook/SKILL.md')).error?.code).toBe(NOT_SERVED);
    expect(textOf(await readUri(admin, 'skill://acme/runbook/SKILL.md'))).toContain(RUNBOOK_TEXT);
    expect(textOf(await readUri(admin, 'skill://ledger/SKILL.md'))).toContain(LEDGER_TEXT);
  });

  it.each([
    ['runbook', RUNBOOK_TEXT],
    ['playbook', PLAYBOOK_TEXT],
  ])('does not read %s through its name with resources/read', async (name, text) => {
    for (const client of [viewer, admin]) {
      const reply = await readUri(client, `skill://${name}/SKILL.md`);
      expect(textOf(reply) ?? '').not.toContain(text);
      expect(reply.error?.code).toBe(NOT_SERVED);
    }
  });

  it.each([
    ['runbook_1', RUNBOOK_TEXT],
    ['playbook_1', PLAYBOOK_TEXT],
    ['ledger', LEDGER_TEXT],
    ['vault', VAULT_TEXT],
  ])('does not read %s through its qualified name with resources/read', async (id, text) => {
    const reply = await readUri(viewer, `skill://${qualifiedNames[id]}/SKILL.md`);
    expect(textOf(reply) ?? '').not.toContain(text);
    expect(reply.error).toBeDefined();
  });

  it.each(['runbook', 'playbook'])('answers skills/get for %s by name as for an unknown skill', async (name) => {
    const unknown = await viewer.request('skills/get', { uri: 'skill://no-such-notes/SKILL.md' });
    for (const client of [viewer, admin]) {
      const reply = await client.request('skills/get', { uri: `skill://${name}/SKILL.md` });
      expect(reply.result).toBeUndefined();
      expect(reply.error?.code).toBe(unknown.error?.code);
    }
  });

  it.each(['runbook_1', 'playbook_1', 'ledger', 'vault'])(
    'answers skills/get for %s by qualified name with an error',
    async (id) => {
      const reply = await viewer.request('skills/get', { uri: `skill://${qualifiedNames[id]}/SKILL.md` });
      expect(reply.result).toBeUndefined();
      expect(reply.error).toBeDefined();
    },
  );

  it("does not serve a stored copy that carries a registered skill's id", async () => {
    const reply = await readUri(viewer, 'skill://copied-notes/SKILL.md');
    expect(textOf(reply) ?? '').not.toContain(RUNBOOK_TEXT);
    expect(reply.error?.code).toBe(NOT_SERVED);
    expect((await viewer.request('skills/get', { uri: 'skill://copied-notes/SKILL.md' })).result).toBeUndefined();
    expect(await listedSkillUris(viewer)).not.toContain('skill://copied-notes/SKILL.md');
  });

  it.each(['viewer', 'admin'])(
    'lists no registered skill under its name or id in skills/list for the %s',
    async (role) => {
      const uris = await listedSkillUris(role === 'viewer' ? viewer : admin);
      for (const name of ['runbook', 'runbook_1', 'playbook', 'playbook_1']) {
        expect(uris).not.toContain(`skill://${name}/SKILL.md`);
      }
    },
  );

  it('keeps judging frontmcp/skills/load by the registered skill', async () => {
    expect((await viewer.request('frontmcp/skills/load', { skillIds: ['runbook'] })).error?.code).toBe(-32003);
    expect((await admin.request('frontmcp/skills/load', { skillIds: ['runbook'] })).error).toBeUndefined();
  });

  it("still serves the provider's own skill", async () => {
    expect(textOf(await readUri(viewer, 'skill://open-notes/SKILL.md'))).toContain('Use open-notes.');
    const got = await viewer.request('skills/get', { uri: 'skill://open-notes/SKILL.md' });
    expect(got.result?.['skill']).toMatchObject({ uri: 'skill://open-notes/SKILL.md' });
    expect(await listedSkillUris(viewer)).toContain('skill://open-notes/SKILL.md');
  });
});

describe('registered skill lookup without an external provider', () => {
  let server: TestFetchServer;
  let viewer: RawSessionClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'no-external-lookup', version: '1.0.0' },
      apps: [DeskApp],
      authorities: { claimsMapping: { roles: 'roles' } },
    } as unknown as Parameters<typeof createTestFetchServer>[0]);
    const inMemory = await createInMemoryServer(server.instance.getScopes()[0] as Scope, {
      authInfo: callerAuth(['viewer']),
    });
    close = inMemory.close;
    viewer = new RawSessionClient(inMemory.clientTransport);
    await viewer.initialize();
  });

  afterAll(async () => {
    await close();
    await (server.instance.getScopes()[0] as Scope).dispose();
  });

  it('answers a registered skill by name as not found', async () => {
    expect((await readUri(viewer, 'skill://runbook/SKILL.md')).error?.code).toBe(NOT_SERVED);
    expect((await readUri(viewer, 'skill://acme/runbook/SKILL.md')).error?.code).toBe(NOT_SERVED);
  });
});
