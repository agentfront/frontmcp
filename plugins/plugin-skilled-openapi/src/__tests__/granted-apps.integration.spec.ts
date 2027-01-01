// A server with incremental authorization and two apps: search_skill, its catalog and load_skill serve the skills of the
// apps the caller's token names, and a bundle's skills belong to the app the plugin is installed on, also in the SDK's
// own skill methods.
import 'reflect-metadata';

import { App, connect, LogLevel, Skill, SkillContext, type DirectClient } from '@frontmcp/sdk';

import { SkilledOpenApiPlugin } from '../index';

const bundle = {
  schemaVersion: 1,
  bundleId: 'acme:desk',
  version: '1.0.0',
  generatedAt: '2026-12-01T12:00:00.000Z',
  sourceDigest: '0'.repeat(64),
  services: [{ id: 'desk', baseUrl: 'https://api.example.com' }],
  authBindings: { vault: { kind: 'bearer', vaultRef: 'desk-token' } },
  skills: [{ id: 'tickets', name: 'tickets', description: 'Tickets.', instructions: '# Tickets', operationIds: [] }],
  operations: {},
};

type AppId = 'notes' | 'payroll';

function appOf(id: AppId, plugins: unknown[]) {
  @Skill({ name: `${id}-steps`, description: `Handbook of ${id}`, instructions: `Steps of ${id}` })
  class StepsSkill extends SkillContext {}
  @App({ id, name: id, skills: [StepsSkill], plugins } as never)
  class DeskApp {}
  return DeskApp;
}

describe('the skills of the apps a token names', () => {
  const clients: DirectClient[] = [];

  beforeAll(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });

  /** A client whose token names `apps`, of a server with the plugin on the app `pluginOn`. */
  async function clientFor(apps: AppId[], pluginOn: AppId): Promise<DirectClient> {
    const plugin = SkilledOpenApiPlugin.init({ source: { type: 'inline', content: bundle }, dev: true } as never);
    const client = await connect(
      {
        info: { name: 'desk', version: '1.0.0' },
        apps: (['payroll', 'notes'] as const).map((id) => appOf(id, id === pluginOn ? [plugin] : [])),
        skillsConfig: { enabled: true },
        logging: { level: LogLevel.Off },
      } as never,
      { session: { id: 'desk-session', user: { sub: 'ada', authorized_apps: apps } } } as never,
    );
    clients.push(client);
    return client;
  }
  const answerOf = async (client: DirectClient, name: string, input: Record<string, unknown>) =>
    JSON.stringify(await client.callTool(name, input));

  it('lists and loads no skill of another app', async () => {
    const client = await clientFor(['notes'], 'notes');

    const found = await answerOf(client, 'search_skill', { query: 'notes payroll' });
    expect(found).toContain('notes-steps');
    expect(found).not.toContain('payroll');
    expect(JSON.stringify(await client.listTools())).not.toContain('payroll-steps');
    expect(await answerOf(client, 'load_skill', { skillId: 'notes-steps' })).toContain('Steps of notes');
    expect(await answerOf(client, 'load_skill', { skillId: 'payroll-steps' })).toContain('SKILL_NOT_FOUND');
    expect(await answerOf(client, 'load_skill', { skillId: 'tickets' })).toContain('# Tickets');
  });

  it("keeps a bundle's skills to the app the plugin is installed on", async () => {
    const search = (client: DirectClient) => client.searchSkills('tickets').then((found) => JSON.stringify(found));

    expect(await search(await clientFor(['notes', 'payroll'], 'payroll'))).toContain('tickets');
    expect(await search(await clientFor(['notes'], 'payroll'))).not.toContain('Tickets.');
  });
});
