/**
 * E2E Tests for the OpenAPI adapter with a spec on disk
 *
 * - A server whose adapter `url` is a relative path loads the spec from the file, lists its tools and calls the API;
 *   the spec's external `$ref`, left unresolved by the default `refResolution`, is named in one warning.
 * - Two servers in one process (`create()`), each with an adapter named `same`, both start: adapter names are
 *   unique per server, not per process.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { create, type DirectMcpServer } from '@frontmcp/sdk';
import { expect, McpTestClient, MockAPIServer, TestServer } from '@frontmcp/testing';

const PETS = [{ petName: 'Rex' }, { petName: 'Tom' }];

/** A parameter whose union has many branches with one pattern, as a generator writes it. */
const PET_TAG = {
  name: 'tag',
  in: 'query',
  schema: {
    anyOf: Array.from({ length: 1_000 }, (_, index) => ({
      type: 'string',
      pattern: '^[a-z]{1,60}-?[a-z]{0,60}$',
      title: `tag ${index}`,
    })),
  },
};

function petsSpec(schema: object) {
  return {
    openapi: '3.0.0',
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        get: {
          operationId: 'listPets',
          summary: 'List pets',
          parameters: [PET_TAG],
          responses: { '200': { description: 'Pets', content: { 'application/json': { schema } } } },
        },
      },
    },
  };
}

describe('OpenAPI adapter — a spec from a local file', () => {
  let dir: string;
  let specFile: string;
  let mockApi: MockAPIServer;
  let baseUrl: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'openapi-local-spec-e2e-'));
    specFile = path.join(dir, 'pets.json');
    await writeFile(specFile, JSON.stringify(petsSpec({ $ref: './pet-list.schema.json' })));
    await writeFile(
      path.join(dir, 'pet-list.schema.json'),
      JSON.stringify({ type: 'array', items: { type: 'object', properties: { petName: { type: 'string' } } } }),
    );
    mockApi = new MockAPIServer({
      openApiSpec: petsSpec({ type: 'array' }),
      routes: [{ method: 'GET', path: '/pets', response: { body: PETS } }],
    });
    baseUrl = (await mockApi.start()).baseUrl;
  });

  afterAll(async () => {
    await mockApi?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  describe('over HTTP, from a relative path', () => {
    let server: TestServer;
    let client: McpTestClient;

    beforeAll(async () => {
      server = await TestServer.start({
        command: 'npx tsx apps/e2e/demo-e2e-openapi/src/main-local-spec.ts',
        project: 'demo-e2e-openapi',
        env: { OPENAPI_SPEC_URL: `./${path.relative(process.cwd(), specFile)}`, OPENAPI_BASE_URL: baseUrl },
        startupTimeout: 30000,
      });
      client = await McpTestClient.create({
        baseUrl: server.info.baseUrl,
        transport: 'streamable-http',
        publicMode: true,
      }).buildAndConnect();
    }, 60000);

    afterAll(async () => {
      await client?.disconnect();
      await server?.stop();
    });

    it('lists the tools of the spec on disk and calls the API', async () => {
      const tools = await client.tools.list();
      expect(tools.map((tool) => tool.name)).toContain('listPets');

      const result = await client.tools.call('listPets', {});
      expect(result).toBeSuccessful();
      expect(result).toHaveTextContent('Rex');
    });

    it('checks a long value with a pattern that many branches of a union share', async () => {
      expect(await client.tools.call('listPets', { tag: 'small-dogs' })).toBeSuccessful();
      expect(await client.tools.call('listPets', { tag: 'a'.repeat(5_000) })).toBeError();
    });

    it("names the spec's unresolved external $ref once, with the option that resolves it", () => {
      const logs = server.getLogs().join('');
      expect(logs.split('external $refs stay unresolved').length - 1).toBe(1);
      expect(logs).toContain('./pet-list.schema.json');
      expect(logs).toContain('loadOptions.refResolution');
    });
  });

  describe('two servers in one process', () => {
    const servers: DirectMcpServer[] = [];

    afterAll(async () => {
      for (const server of servers) await server.dispose();
    });

    it('starts both with an adapter named the same, each listing its tools', async () => {
      const config = () => ({
        info: { name: 'local-spec-direct', version: '1.0.0' },
        adapters: [OpenapiAdapter.init({ name: 'same', spec: petsSpec({ type: 'array' }), baseUrl })],
      });

      servers.push(await create(config()));
      servers.push(await create(config()));

      for (const server of servers) {
        const { tools } = await server.listTools();
        expect(tools.map((tool) => tool.name)).toContain('listPets');
      }
    });
  });
});
