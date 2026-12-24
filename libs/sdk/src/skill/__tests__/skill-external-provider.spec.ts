/**
 * An external skill provider set through `skillsConfig.externalProvider` is installed while the scope
 * starts: in `'read-only'` mode the server searches and loads skills through it, even when it declares
 * none itself; in `'persistent'` mode `this.scope.skills.syncToExternal()` copies the local skills to it.
 */
import 'reflect-metadata';

import { App, LogLevel, ScopeEntry, skill, Tool, ToolContext } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import { connect, type DirectClient } from '../../direct';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { ExternalSkillProviderBase } from '../providers/external-skill.provider';
import { SkillCatalogSourceToken, type SkillCatalogSource } from '../skill-catalog-source';
import { composeCallerInstructions } from '../skill-instructions.helper';
import type { SkillSearchResult } from '../skill-storage.interface';

const remoteSkill: SkillContent = {
  id: 'remote-skill',
  name: 'remote-skill',
  description: 'Served by the external store',
  instructions: 'Do the remote thing.',
  tools: [],
};

class InMemoryExternalProvider extends ExternalSkillProviderBase {
  readonly upserted: string[] = [];

  protected async fetchSkill(skillId: string): Promise<SkillContent | null> {
    return skillId === remoteSkill.id ? remoteSkill : null;
  }
  protected async fetchSkills(): Promise<SkillContent[]> {
    return [remoteSkill];
  }
  protected async searchExternal(): Promise<SkillSearchResult[]> {
    return [
      {
        metadata: { name: remoteSkill.name, description: remoteSkill.description, instructions: '' },
        score: 0.9,
        availableTools: [],
        missingTools: [],
        source: 'external',
      },
    ];
  }
  protected async upsertSkill(content: SkillContent): Promise<void> {
    this.upserted.push(content.id);
  }
  protected async deleteSkill(): Promise<void> {
    return undefined;
  }
  protected async countExternal(): Promise<number> {
    return 1;
  }
  protected async existsExternal(skillId: string): Promise<boolean> {
    return skillId === remoteSkill.id;
  }
}

@Tool({ name: 'sync_skills', inputSchema: {} })
class SyncSkillsTool extends ToolContext {
  async execute() {
    const result = await this.get(ScopeEntry).skills.syncToExternal();
    return { added: result?.added ?? [] };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [SyncSkillsTool],
  skills: [skill({ name: 'local-skill', description: 'Local', instructions: 'Local.' })],
})
class DeskApp {}

@Tool({ name: 'noop', inputSchema: {} })
class NoopTool extends ToolContext {
  async execute() {
    return 'ok';
  }
}

@App({ id: 'bare', name: 'Bare', tools: [NoopTool] })
class BareApp {}

function connectWith(apps: Array<typeof DeskApp>, externalProvider: unknown, options = {}): Promise<DirectClient> {
  return connect({
    info: { name: 'external-skills', version: '1.0.0' },
    apps,
    skillsConfig: { externalProvider },
    logging: { level: LogLevel.Off },
    ...options,
  } as Parameters<typeof connect>[0]);
}

describe('skillsConfig.externalProvider', () => {
  let client: DirectClient | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  it('loads skills through a read-only external provider', async () => {
    client = await connectWith([DeskApp], new InMemoryExternalProvider({ mode: 'read-only' }));

    const loaded = await client.loadSkills(['remote-skill']);

    expect(loaded.skills.map((entry) => entry.id)).toEqual(['remote-skill']);
  });

  it('searches skills through a read-only external provider', async () => {
    client = await connectWith([DeskApp], new InMemoryExternalProvider({ mode: 'read-only' }));

    const found = await client.searchSkills('remote');

    expect(found.skills.map((entry) => entry.name)).toContain('remote-skill');
  });

  it('serves skills from a read-only external provider on a server that declares none', async () => {
    client = await connectWith([BareApp], new InMemoryExternalProvider({ mode: 'read-only' }));

    const loaded = await client.loadSkills(['remote-skill']);

    expect(loaded.skills.map((entry) => entry.id)).toEqual(['remote-skill']);
  });

  it('copies the local skills to a persistent external provider on syncToExternal()', async () => {
    const provider = new InMemoryExternalProvider({ mode: 'persistent' });
    client = await connectWith([DeskApp], provider);

    await client.callTool('sync_skills', {});

    expect(provider.upserted).toEqual(['local-skill']);
  });

  it('refuses a value that is not an external skill provider', async () => {
    await expect(connectWith([DeskApp], { mode: 'read-only' })).rejects.toThrow(/externalProvider/);
  });

  it('refuses an object that lacks part of the provider interface', async () => {
    const partial = {
      initialize: async () => undefined,
      isReadOnly: () => true,
      search: async () => [],
      load: async () => null,
    };

    await expect(connectWith([DeskApp], partial)).rejects.toThrow(/externalProvider/);
  });

  it('initializes the provider before the server uses it', async () => {
    class ConnectingProvider extends InMemoryExternalProvider {
      connected = false;
      override async initialize(): Promise<void> {
        await super.initialize();
        this.connected = true;
      }
      protected override async searchExternal(): Promise<SkillSearchResult[]> {
        if (!this.connected) throw new Error('not connected');
        return super.searchExternal();
      }
    }
    client = await connectWith([BareApp], new ConnectingProvider({ mode: 'read-only' }));

    const found = await client.searchSkills('remote');

    expect(found.skills.map((entry) => entry.name)).toContain('remote-skill');
  });

  it("subscribes to a provider's skill while a plugin's skills haven't loaded", async () => {
    const source: SkillCatalogSource = { ready: async () => undefined, notLoadedReason: () => 'pull responded 503' };
    client = await connectWith([DeskApp], new InMemoryExternalProvider({ mode: 'read-only' }), {
      providers: [{ name: 'test:skill-source', provide: SkillCatalogSourceToken, useValue: source }],
    });

    await expect(client.subscribeResource('skill://remote-skill/SKILL.md')).resolves.toBeUndefined();
    await expect(client.subscribeResource('skill://unknown-skill/SKILL.md')).rejects.toThrow(
      /No skill bundle is loaded/,
    );
  });

  it("lists a read-only provider's skills in skills/list and reads their SKILL.md", async () => {
    client = await connectWith([DeskApp], new InMemoryExternalProvider({ mode: 'read-only' }));

    const listed = await client.listSkills();
    const skillMd = await client.readResource('skill://remote-skill/SKILL.md');

    expect(listed.skills.map((entry) => entry.uri)).toEqual(
      expect.arrayContaining(['skill://local-skill/SKILL.md', 'skill://remote-skill/SKILL.md']),
    );
    expect((skillMd.contents[0] as { text?: string }).text).toContain('Do the remote thing.');
  });

  it('lists every skill of a read-only provider that caps its pages, across skills/list pages', async () => {
    const stored: SkillContent[] = Array.from({ length: 120 }, (_, index) => ({
      ...remoteSkill,
      id: `remote-${String(index).padStart(3, '0')}`,
      name: `remote-${String(index).padStart(3, '0')}`,
    }));
    class CappedProvider extends InMemoryExternalProvider {
      protected override async fetchSkill(skillId: string): Promise<SkillContent | null> {
        return stored.find((content) => content.id === skillId) ?? null;
      }
      protected override async fetchSkills(options?: { offset?: number; limit?: number }): Promise<SkillContent[]> {
        const offset = options?.offset ?? 0;
        return stored.slice(offset, offset + Math.min(options?.limit ?? 50, 100));
      }
      protected override async countExternal(): Promise<number> {
        return stored.length;
      }
    }
    client = await connectWith([BareApp], new CappedProvider({ mode: 'read-only' }));

    const uris: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listSkills(cursor === undefined ? undefined : { cursor });
      uris.push(...page.skills.map((entry) => entry.uri));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(uris).toEqual(stored.map((content) => `skill://${content.name}/SKILL.md`));
  });

  it("serves a read-only provider's skills through skill:// on a server that declares none", async () => {
    client = await connectWith([BareApp], new InMemoryExternalProvider({ mode: 'read-only' }));

    const skillMd = await client.readResource('skill://remote-skill/SKILL.md');

    expect((skillMd.contents[0] as { text?: string }).text).toContain('name: remote-skill');
  });
});

describe('skillsConfig.externalProvider in the default initialize instructions', () => {
  const indexLine = "This server has skills: the `skills/list` request gives each skill's `SKILL.md` URI.";

  async function instructionsWith(apps: Array<typeof DeskApp>): Promise<string> {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'external-skills-instructions', version: '1.0.0' },
      apps,
      skillsConfig: { externalProvider: new InMemoryExternalProvider({ mode: 'read-only' }) },
      logging: { level: LogLevel.Off },
    });
    const [scope] = instance.getScopes();
    if (!scope) throw new Error('the config produced no scope');
    return composeCallerInstructions(scope, { ctx: { authInfo: {} } });
  }

  it("counts no skill, as skills/list also lists the provider's", async () => {
    await expect(instructionsWith([DeskApp])).resolves.toBe(indexLine);
  });

  it('points at skills/list on a server that declares no skill itself', async () => {
    await expect(instructionsWith([BareApp])).resolves.toBe(indexLine);
  });
});
