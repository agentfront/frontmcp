/** Which resource serves a URI that a remote server lists too, and the skill URIs that are left to it. */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Resource, resource, resourceTemplate, skill, type FrontMcpConfigInput } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import { McpClientService } from '../../remote-mcp/mcp-client.service';
import type { McpClientConnection, McpRemoteCapabilities } from '../../remote-mcp/mcp-client.types';
import { ExternalSkillProviderBase } from '../../skill/providers/external-skill.provider';

const URL_OF_PARTNER = 'http://localhost:65530/mcp';
const own = () => (uri: string) => ({ contents: [{ uri, text: 'own' }] });

const policy = resource({ name: 'policy', uri: 'docs://policy' })(own());
const page = resourceTemplate({ name: 'page', uriTemplate: 'docs://pages/{page}' })(own());
const review = skill({ name: 'review', description: 'Reviews a change', instructions: 'Read the change first.' });

@App({ id: 'docs', name: 'Docs', resources: [policy, page], skills: [review] })
class DocsApp {}

@App({ id: 'mirror', name: 'Mirror', resources: [Resource.remote(URL_OF_PARTNER, 'r0')] })
class MirrorApp {}

const manual = { id: 'manual', name: 'manual', description: 'The manual', instructions: 'Kept outside.' };

class KeptSkills extends ExternalSkillProviderBase {
  protected fetchSkill = async (id: string): Promise<SkillContent | null> =>
    id === manual.id ? ({ ...manual, tools: [] } as SkillContent) : null;
  protected fetchSkills = async () => [];
  protected searchExternal = async () => [];
  protected upsertSkill = async () => undefined;
  protected deleteSkill = async () => undefined;
  protected countExternal = async () => 1;
  protected existsExternal = async (id: string) => id === manual.id;
}

describe('resources of a remote server', () => {
  const servers: TestFetchServer[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const { instance } of servers.splice(0)) await instance.shutdown();
  });

  async function serverWith(
    apps: unknown[],
    listed: { resources: string[]; templates?: string[] },
    options: Partial<FrontMcpConfigInput> = {},
  ) {
    const client = McpClientService.prototype;
    jest.spyOn(client, 'connect').mockResolvedValue({ status: 'connected' } as unknown as McpClientConnection);
    jest.spyOn(client, 'discoverCapabilities').mockResolvedValue({
      tools: [],
      resources: listed.resources.map((uri, index) => ({ name: `r${index}`, uri })),
      resourceTemplates: (listed.templates ?? []).map((uriTemplate, index) => ({ name: `t${index}`, uriTemplate })),
      prompts: [],
      fetchedAt: new Date(),
    } as McpRemoteCapabilities);
    jest
      .spyOn(client, 'readResource')
      .mockImplementation(async (_app, uri) => ({ contents: [{ uri, text: 'partner' }] }));
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps,
      auth: { mode: 'public' },
      ...options,
    } as unknown as FrontMcpConfigInput);
    servers.push(server);
    const send = async (method: string, params: object) =>
      (await rpc20260728(server.handler, method, params as Record<string, unknown>)).message.result as any;
    return {
      names: async (uri: string) =>
        (await send('resources/list', {})).resources.flatMap((entry: any) => (entry.uri === uri ? [entry.name] : [])),
      templates: async () =>
        (await send('resources/templates/list', {})).resourceTemplates.map((entry: any) => entry.name),
      text: async (uri: string) => (await send('resources/read', { uri })).contents[0].text,
    };
  }

  const partner = App.remote(URL_OF_PARTNER, { name: 'partner' });

  it.each([
    ['listed first', [partner, DocsApp]],
    ['listed last', [DocsApp, partner]],
    ['taken by name', [MirrorApp, DocsApp]],
  ])('%s, are listed under the URIs that no other resource or template serves', async (_label, apps) => {
    const taken = await serverWith(apps, { resources: ['docs://policy'], templates: ['docs://pages/{page}'] });
    expect(await taken.names('docs://policy')).toEqual(['policy']);
    expect(await taken.templates()).toContain('page');
    expect(await taken.templates()).not.toContain('t0');

    const matched = await serverWith(apps, { resources: ['docs://pages/1'] });
    expect(await matched.names('docs://pages/1')).toEqual([]);

    const free = await serverWith(apps, { resources: ['docs://status'] });
    expect(await free.names('docs://status')).toEqual([expect.stringMatching(/r0$/)]);
  });

  it('are read under their skill:// URIs on a server with skills of its own', async () => {
    const uris = ['skill://triage/SKILL.md', 'skill://triage/notes.md'];
    const server = await serverWith([DocsApp, partner], { resources: uris });

    for (const uri of uris) {
      expect(await server.names(uri)).toHaveLength(1);
      expect(await server.text(uri)).toBe('partner');
    }
    expect(await server.text('skill://review/SKILL.md')).toContain('Read the change first.');
  });

  it.each(['skill://{topic}/SKILL.md', 'skill://{+skillPath}/SKILL.md'])(
    'are read through the template %s too, for a skill the server does not have',
    async (template) => {
      const server = await serverWith([DocsApp, partner], { resources: [], templates: [template] });

      expect(await server.text('skill://triage/SKILL.md')).toBe('partner');
      expect(await server.text('skill://review/SKILL.md')).toContain('Read the change first.');
    },
  );

  it('come after a skill of a read-only external provider', async () => {
    const uris = ['skill://manual/SKILL.md', 'skill://triage/SKILL.md'];
    const skillsConfig = { enabled: true, externalProvider: new KeptSkills({ mode: 'read-only' }) };
    const server = await serverWith([DocsApp, partner], { resources: uris }, { skillsConfig } as never);

    expect(await server.text(uris[0])).toContain('Kept outside.');
    expect(await server.names(uris[0])).toEqual([]);
    expect(await server.text(uris[1])).toBe('partner');
    expect(await server.names(uris[1])).toHaveLength(1);
  });
});
