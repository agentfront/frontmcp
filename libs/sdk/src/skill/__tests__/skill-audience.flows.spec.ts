/** Who a skill is for (`availableWhen.surface`, `visibility`), the same on each flow that serves it by name or URI. */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  FlowHooksOf,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  skill,
  type FlowCtxOf,
  type LogRecord,
} from '../../common';
import type { SkillContent } from '../../common/interfaces';
import type { SkillMetadata } from '../../common/metadata';
import { connect } from '../../direct';
import type { DirectClient } from '../../direct/client.types';
import { ExternalSkillProviderBase } from '../providers/external-skill.provider';

const guide = (name: string, extra: Partial<SkillMetadata> = {}) => ({
  name,
  description: `About ${name}`,
  instructions: `Steps of ${name}`,
  ...extra,
});

const FOR_AGENTS = { availableWhen: { surface: ['agent' as const] } };

/** A read-only store with a skill for everybody, one for agents, one for the HTTP endpoints and one with a flag. */
class StoredSkills extends ExternalSkillProviderBase {
  private readonly stored = [
    guide('stored-open'),
    guide('stored-agents', FOR_AGENTS),
    guide('stored-web', { visibility: 'http' }),
    guide('stored-flagged', { featureFlag: 'beta' } as object),
  ].map((metadata) => ({ ...metadata, id: metadata.name, tools: [] }) as unknown as SkillContent);

  protected fetchSkill = async (id: string) => this.stored.find((each) => each.id === id) ?? null;
  protected fetchSkills = async () => this.stored;
  protected searchExternal = async () => [];
  protected upsertSkill = async () => undefined;
  protected deleteSkill = async () => undefined;
  protected countExternal = async () => this.stored.length;
  protected existsExternal = async (id: string) => this.stored.some((each) => each.id === id);
  protected override skillToMetadata = (content: SkillContent) => ({ ...content }) as unknown as SkillMetadata;
}

/** Enforces `featureFlag` on skills, with every flag on. */
@Plugin({ name: 'flags', enforcesMetadata: ['featureFlag'] })
class FlagsPlugin {
  @(FlowHooksOf('skills:filter').Did('filterSkills'))
  keepAll(_ctx: FlowCtxOf<'skills:filter'>) {}
}

@App({
  id: 'desk',
  name: 'Desk',
  skills: [
    skill(guide('guide-open')),
    skill(guide('guide-agents', FOR_AGENTS)),
    skill(guide('guide-web', { visibility: 'http' })),
    skill(guide('guide-mcp', { visibility: 'mcp' })),
  ],
})
class DeskApp {}

const leftOut: string[] = [];
@LogTransport({ name: 'keep-left-out', description: 'Keeps the lines about skills that are not served' })
class KeepLeftOut extends LogTransportInterface {
  log({ message }: LogRecord): void {
    if (message.includes('not served')) leftOut.push(message);
  }
}

const configWith = (plugins: unknown[] = [], logging: object = { level: LogLevel.Off }) =>
  ({
    info: { name: 'audiences', version: '1.0.0' },
    apps: [DeskApp],
    plugins,
    logging,
    skillsConfig: { enabled: true, externalProvider: new StoredSkills({ mode: 'read-only' }) },
  }) as never;

/** The flows that serve the skill to a client over MCP. */
async function servedBy(client: DirectClient, name: string): Promise<string[]> {
  const uri = `skill://${name}/SKILL.md`;
  const asks: Record<string, () => Promise<unknown>> = {
    load: async () => {
      const { skills } = (await client.loadSkills([name])) as { skills: unknown[] };
      if (skills.length === 0) throw new Error('not found');
    },
    read: () => client.readResource(uri),
    subscribe: () => client.subscribeResource(uri),
  };
  const served: string[] = [];
  for (const [flow, ask] of Object.entries(asks)) {
    await ask().then(
      () => served.push(flow),
      () => undefined,
    );
  }
  return served;
}

describe('who a skill is for, on each flow that serves it', () => {
  const EVERY_FLOW = ['load', 'read', 'subscribe'];
  let client: DirectClient;
  let http: TestFetchServer;

  beforeAll(async () => {
    client = await connect(configWith());
    http = await createTestFetchServer(configWith());
  });
  afterAll(async () => {
    await client.close();
    await http.instance.disposeScopes();
  });

  it.each(['guide-open', 'guide-mcp', 'stored-open'])(
    'serves %s, which MCP clients are offered, on each',
    async (name) => {
      expect(await servedBy(client, name)).toEqual(EVERY_FLOW);
    },
  );

  it.each(['guide-agents', 'guide-web', 'stored-agents', 'stored-web'])(
    'serves %s, which is not for MCP clients, on none',
    async (name) => {
      expect(await servedBy(client, name)).toEqual([]);
    },
  );

  it('answers `GET /skills/{id}` for a skill for MCP only as for an unknown one', async () => {
    const get = async (name: string) => {
      const response = await http.handler(new Request(`http://localhost/skills/${name}`));
      return { status: response.status, body: (await response.text()).replaceAll(name, '<name>') };
    };

    expect((await get('guide-web')).status).toBe(200);
    expect(await get('guide-mcp')).toEqual({ status: 404, body: (await get('no-such-guide')).body });
  });

  it('serves a skill of a provider with a field only a plugin enforces once such a plugin is installed', async () => {
    expect(await servedBy(client, 'stored-flagged')).toEqual([]);

    const flagged = await connect(configWith([FlagsPlugin]));
    expect(await servedBy(flagged, 'stored-flagged')).toEqual(EVERY_FLOW);
    await flagged.close();
  });

  it('logs once that it leaves such a skill out', async () => {
    const logged = await connect(configWith([], { enableConsole: false, transports: [KeepLeftOut] }));
    for (let times = 0; times < 3; times++) await servedBy(logged, 'stored-flagged');
    await logged.close();

    expect(leftOut.map((line) => line.replace(/^.*not served: /, ''))).toEqual([
      expect.stringMatching(/^Skill "stored-flagged" declares 'featureFlag'/),
    ]);
  });
});
