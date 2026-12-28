/**
 * `App.remote()` end to end through a real scope, with the network mocked at
 * the `McpClientService` boundary.
 *
 * - `transportOptions.protocolVersion` reaches the client (the metadata schema
 *   used to strip it, so every remote connected with `initialize`).
 * - Each remote entry is listed once: the remote app's registries live on the
 *   scope's providers, so the scope used to adopt them twice; and every
 *   re-discovery (cache expiry) registered another copy.
 */
import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext, type RemoteStaticCredentials, type RemoteUrlAppOptions } from '../../common';
import { frontMcpRemoteAppMetadataSchema } from '../../common/metadata/app.metadata';
import type { DirectMcpServer } from '../../direct/direct.types';
import { McpClientService } from '../../remote-mcp/mcp-client.service';
import type { McpClientConnection, McpConnectRequest, McpRemoteCapabilities } from '../../remote-mcp/mcp-client.types';

const capabilities: McpRemoteCapabilities = {
  tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }],
  resources: [{ name: 'status', uri: 'test://status', mimeType: 'text/plain' }],
  resourceTemplates: [{ name: 'item', uriTemplate: 'test://items/{id}', mimeType: 'text/plain' }],
  prompts: [{ name: 'greeting', description: 'Greeting' }],
  fetchedAt: new Date(),
};

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe('App.remote()', () => {
  let server: DirectMcpServer | undefined;
  let connect: jest.SpyInstance<Promise<McpClientConnection>, [McpConnectRequest]>;
  let discover: jest.SpyInstance<Promise<McpRemoteCapabilities>, [string]>;

  beforeEach(() => {
    connect = jest
      .spyOn(McpClientService.prototype, 'connect')
      .mockImplementation(async () => ({ status: 'connected' }) as unknown as McpClientConnection);
    discover = jest.spyOn(McpClientService.prototype, 'discoverCapabilities').mockResolvedValue(capabilities);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (server) {
      await server.dispose().catch(() => undefined);
      server = undefined;
    }
  });

  async function createGateway(options: Partial<RemoteUrlAppOptions> = {}): Promise<DirectMcpServer> {
    const { FrontMcpInstance } = await import('../../front-mcp/front-mcp');
    server = await FrontMcpInstance.createDirect({
      info: { name: 'remote-gateway', version: '1.0.0' },
      apps: [App.remote('http://localhost:65530/mcp', { name: 'upstream', namespace: 'up', ...options })],
    });
    return server;
  }

  describe('remoteAuth', () => {
    it("keeps mode 'mapped' and its mapper through the metadata schema, and hands it to the client", async () => {
      const mapper = () => ({ type: 'apiKey' as const, value: 'key' });
      const parsed = frontMcpRemoteAppMetadataSchema.parse(
        App.remote('https://api.example.com/mcp', { remoteAuth: { mode: 'mapped', mapper } }),
      );
      expect(parsed.remoteAuth).toEqual({ mode: 'mapped', mapper });

      await createGateway({ remoteAuth: { mode: 'mapped', mapper } });
      expect(connect.mock.calls[0][0].auth).toEqual({ mode: 'mapped', mapper });
    });

    it('rejects a mapped mode without a mapper function', () => {
      const result = frontMcpRemoteAppMetadataSchema.safeParse({
        ...App.remote('https://api.example.com/mcp'),
        remoteAuth: { mode: 'mapped', mapper: 'key' },
      });
      expect(result.success).toBe(false);
    });

    describe("a 'static' credential", () => {
      const refusal = 'remoteAuth.credentials.value must be a string that is not empty or blank.';
      const staticAuth = (type: RemoteStaticCredentials['type'], value: unknown) => ({
        mode: 'static' as const,
        credentials: { type, value: value as string },
      });

      it.each([
        ['bearer', 'empty', ''],
        ['basic', 'blank', ' \t\n'],
        ['apiKey', 'blank', '   '],
        ['bearer', 'missing', undefined],
        ['bearer', 'not a string', 4711],
      ] as const)('of type %s that is %s stops the start, and the error names the app', async (type, _, value) => {
        const start = createGateway({ remoteAuth: staticAuth(type, value) });

        const error: Error = await start.then(
          () => new Error('the server started'),
          (reason) => reason,
        );
        expect(error.message.replaceAll('\\', '')).toContain(`Remote app "upstream": ${refusal}`);
        expect(error.message).not.toContain('4711');
        expect(connect).not.toHaveBeenCalled();
      });

      it('that is empty is refused by @FrontMcp too', () => {
        const decorate = FrontMcp({
          info: { name: 'remote-gateway', version: '1.0.0' },
          apps: [App.remote('https://crm.example.com/mcp', { remoteAuth: staticAuth('bearer', '') })],
          serve: false,
        });

        expect(() => decorate(class Server {})).toThrow(refusal);
      });

      const failing = (field: string) => ({
        enumerable: true,
        get: () => {
          throw new ReferenceError(`Cannot access '${field}' before initialization`);
        },
      });
      it.each<[string, object]>([
        ['a module of a circular import', Object.defineProperty({}, 'Billing', failing('Billing'))],
        ['an object whose remoteAuth cannot be read', Object.defineProperty({}, 'remoteAuth', failing('remoteAuth'))],
        ['an app without a name', { urlType: 'url', url: 'https://a.example', remoteAuth: staticAuth('bearer', '') }],
      ])('is not named for %s: the error says what an item of apps is', (_, item) => {
        const info = { name: 'remote-gateway', version: '1.0.0' };

        expect(() => FrontMcp({ info, apps: [item as never], serve: false })(class Server {})).toThrow(
          'apps items must be annotated with @App()',
        );
      });

      it('with spaces around it is kept as it is', async () => {
        await createGateway({ remoteAuth: staticAuth('apiKey', ' key ') });

        expect(connect.mock.calls[0][0].auth).toEqual(staticAuth('apiKey', ' key '));
      });
    });
  });

  describe('transportOptions.protocolVersion', () => {
    it.each(['legacy', '2026-07-28', 'auto'] as const)('keeps "%s" through the metadata schema', (protocolVersion) => {
      const parsed = frontMcpRemoteAppMetadataSchema.parse(
        App.remote('https://api.example.com/mcp', { transportOptions: { protocolVersion } }),
      );
      expect(parsed.transportOptions?.protocolVersion).toBe(protocolVersion);
    });

    it('rejects an unknown revision', () => {
      const result = frontMcpRemoteAppMetadataSchema.safeParse({
        ...App.remote('https://api.example.com/mcp'),
        transportOptions: { protocolVersion: '2099-01-01' },
      });
      expect(result.success).toBe(false);
    });

    it('passes the requested revision to the MCP client', async () => {
      await createGateway({ transportOptions: { protocolVersion: '2026-07-28', headers: { 'x-a': '1' } } });

      expect(connect).toHaveBeenCalledTimes(1);
      const [request] = connect.mock.calls[0];
      expect(request.transportType).toBe('http');
      expect(request.transportOptions).toEqual(
        expect.objectContaining({ protocolVersion: '2026-07-28', headers: { 'x-a': '1' } }),
      );
    });

    it('leaves the revision unset (legacy) when not configured', async () => {
      await createGateway();
      const [request] = connect.mock.calls[0];
      expect(request.transportOptions).toEqual(expect.objectContaining({ protocolVersion: undefined }));
    });
  });

  describe('filter (#766)', () => {
    it('proxies only the entries the filter lets through, matched by their remote names', async () => {
      const srv = await createGateway({
        filter: { exclude: { tools: ['ech*'], prompts: ['greeting'], resources: ['item'] } },
      });

      expect((await srv.listTools()).tools).toEqual([]);
      expect((await srv.listPrompts()).prompts).toEqual([]);
      expect((await srv.listResourceTemplates()).resourceTemplates).toEqual([]);
      expect((await srv.listResources()).resources.map((r) => r.uri)).toEqual(['test://status']);
    });

    it("with default: 'exclude', proxies only what include names", async () => {
      const srv = await createGateway({ filter: { default: 'exclude', include: { tools: ['echo'] } } });

      expect((await srv.listTools()).tools.map((t) => t.name)).toEqual(['up.echo']);
      expect((await srv.listResources()).resources).toEqual([]);
      expect((await srv.listPrompts()).prompts).toEqual([]);
    });
  });

  describe('listing', () => {
    it('lists each remote resource template once', async () => {
      const srv = await createGateway();
      const { resourceTemplates } = await srv.listResourceTemplates();
      expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual(['test://items/{id}']);
    });

    it('lists each remote resource, tool and prompt once', async () => {
      const srv = await createGateway();
      const { resources } = await srv.listResources();
      const { tools } = await srv.listTools();
      const { prompts } = await srv.listPrompts();
      expect(resources.map((r) => r.uri)).toEqual(['test://status']);
      expect(tools.map((t) => t.name)).toEqual(['up.echo']);
      expect(prompts.map((p) => p.name)).toEqual(['up.greeting']);
    });

    it('lists the entries of every remote once when the gateway has several remotes', async () => {
      const { FrontMcpInstance } = await import('../../front-mcp/front-mcp');
      server = await FrontMcpInstance.createDirect({
        info: { name: 'remote-gateway', version: '1.0.0' },
        apps: [
          App.remote('http://localhost:65530/mcp', { name: 'first', namespace: 'a' }),
          App.remote('http://localhost:65531/mcp', { name: 'second', namespace: 'b' }),
          App.remote('http://localhost:65532/mcp', { name: 'third', namespace: 'c' }),
        ],
      });

      const templates = (await server.listResourceTemplates()).resourceTemplates.map((t) => t.name).sort();
      const tools = (await server.listTools()).tools.map((t) => t.name).sort();
      const prompts = (await server.listPrompts()).prompts.map((p) => p.name).sort();
      const resources = (await server.listResources()).resources.map((r) => r.name).sort();

      // The three remotes share the URI test://status and the URI template test://items/{id}: each names one
      // resource, the first remote's (#766)
      expect(templates).toEqual(['a.item']);
      expect(tools).toEqual(['a.echo', 'b.echo', 'c.echo']);
      expect(prompts).toEqual(['a.greeting', 'b.greeting', 'c.greeting']);
      expect(resources).toEqual(['a.status']);
    });

    it('does not pile up copies when the capability cache expires and the remote is re-discovered', async () => {
      const srv = await createGateway({ cacheTTL: 1 });
      await srv.listResourceTemplates();
      await tick();
      const { resourceTemplates } = await srv.listResourceTemplates();
      await tick();
      const { resources } = await srv.listResources();
      await tick();
      const { tools } = await srv.listTools();
      await tick();
      const { prompts } = await srv.listPrompts();

      expect(discover.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual(['test://items/{id}']);
      expect(resources.map((r) => r.uri)).toEqual(['test://status']);
      expect(tools.map((t) => t.name)).toEqual(['up.echo']);
      expect(prompts.map((p) => p.name)).toEqual(['up.greeting']);
    });

    it('skips a remote tool named like a local alias and loads the rest, once per discovery', async () => {
      @Tool({ name: 'local_echo', aliases: ['up.echo'], inputSchema: {} })
      class LocalEchoTool extends ToolContext {
        async execute() {
          return 'local';
        }
      }
      @App({ id: 'local', name: 'local', tools: [LocalEchoTool] })
      class LocalApp {}

      discover.mockResolvedValue({
        ...capabilities,
        tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }, ...capabilities.tools],
      });
      const { FrontMcpInstance } = await import('../../front-mcp/front-mcp');
      server = await FrontMcpInstance.createDirect({
        info: { name: 'remote-gateway', version: '1.0.0' },
        apps: [LocalApp, App.remote('http://localhost:65530/mcp', { name: 'upstream', namespace: 'up', cacheTTL: 1 })],
      });

      expect((await server.listTools()).tools.map((t) => t.name).sort()).toEqual(['local_echo', 'up.ping']);
      await tick();
      expect((await server.listTools()).tools.map((t) => t.name).sort()).toEqual(['local_echo', 'up.ping']);
      expect((await server.listPrompts()).prompts.map((p) => p.name)).toEqual(['up.greeting']);
      expect(JSON.stringify((await server.callTool('up.echo', {})).content)).toContain('local');
    });

    it('drops entries the remote no longer offers after a re-discovery', async () => {
      const srv = await createGateway({ cacheTTL: 1 });
      expect((await srv.listResourceTemplates()).resourceTemplates).toHaveLength(1);

      discover.mockResolvedValue({ ...capabilities, resourceTemplates: [], tools: [] });
      await tick();

      expect((await srv.listResourceTemplates()).resourceTemplates).toEqual([]);
      await tick();
      expect((await srv.listTools()).tools).toEqual([]);
    });
  });
});
