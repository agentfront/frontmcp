/**
 * `read_skill` (`skillsConfig.tool`) beside the plugin's tools, which serve skills already: the plugin's stay the way
 * in (they find a skill and give its actions), and `read_skill` adds the files of the server's own skills.
 */
import 'reflect-metadata';

import { Client } from '@frontmcp/protocol/client';
import { App, createInMemoryServer, FrontMcpInstance, LogLevel, skill } from '@frontmcp/sdk';
import { compileSkilledBundleFromOpenApi } from '@frontmcp/skill-bundles';

import { SkilledOpenApiPlugin } from '../index';

const returns = skill({ name: 'returns', description: 'Take a pet back', instructions: 'Ask for the receipt.' });

@App({ id: 'desk', name: 'Desk', skills: [returns] })
class DeskApp {}

describe('read_skill beside the Skilled OpenAPI plugin', () => {
  let client: Client;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const operation = { operationId: 'findPets', summary: 'Finds pets.', responses: { 200: { description: 'OK' } } };
    const bundle = await compileSkilledBundleFromOpenApi(
      { openapi: '3.0.3', info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { get: operation } } },
      [
        {
          id: 'pet-catalog',
          name: 'pet-catalog',
          description: 'Find dogs, cats and birds.',
          instructions: '# Pet catalog',
          operationIds: ['findPets'],
        },
      ],
      { bundleId: 'shop', version: '1.0.0', baseUrl: 'https://shop.example' },
    );
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'shop', version: '1.0.0' },
      apps: [DeskApp],
      skillsConfig: { tool: true },
      logging: { level: LogLevel.Off },
      plugins: [SkilledOpenApiPlugin.init({ source: { type: 'inline', content: bundle }, requireSignature: false })],
    });
    const scope = instance.getScopes()[0];
    if (!scope) throw new Error('the server config produced no scope');
    const inMemory = await createInMemoryServer(scope as Parameters<typeof createInMemoryServer>[0]);
    closeServer = inMemory.close;
    client = new Client({ name: 'read-skill-tool', version: '1.0.0' });
    await client.connect(inMemory.clientTransport);
  });

  afterAll(async () => {
    await client?.close();
    await closeServer?.();
  });

  const read = async (name: string) =>
    JSON.stringify(await client.callTool({ name: 'read_skill', arguments: { name } }));

  it("points to the plugin's tools in its description and in the instructions, without a second catalog", async () => {
    const { tools } = await client.listTools();
    const description = tools.find(({ name }) => name === 'read_skill')?.description;

    expect(description).toContain('This server has 2 skills: load one by name with `load_skill`');
    expect(description).not.toContain('**pet-catalog**');
    expect(client.getInstructions()).toContain('load one by name with `load_skill`');
    expect(client.getInstructions()).not.toContain('read_skill');
  });

  it("reads the server's own skills and the plugin's, with their actions", async () => {
    expect(await read('returns')).toContain('Ask for the receipt.');
    expect(await read('pet-catalog')).toContain('findPets');
  });
});
