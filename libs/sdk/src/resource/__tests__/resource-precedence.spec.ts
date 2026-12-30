/** The resources of a server serve their URIs before those of a remote app, in whatever order the apps are listed. */
import 'reflect-metadata';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Resource,
  ResourceContext,
  ResourceTemplate,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const lines: string[] = [];

@LogTransport({ name: 'lines', description: 'Keeps the lines' })
class Lines extends LogTransportInterface {
  log({ message }: { message: string }): void {
    lines.push(message);
  }
}

@Resource({ name: 'policy', uri: 'docs://policy' })
class Policy extends ResourceContext {
  async execute() {
    return 'own';
  }
}

@ResourceTemplate({ name: 'page', uriTemplate: 'docs://pages/{id}' })
class Page extends ResourceContext<{ id: string }> {
  async execute(_uri: string, { id }: { id: string }) {
    return `own ${id}`;
  }
}

@App({ id: 'docs', name: 'docs', resources: [Policy, Page] })
class DocsApp {}

const REMOTE_URIS = ['docs://policy', 'docs://pages/7', 'docs://terms', 'skill://index', 'DOCS://policy'];

function fakeRemote(): void {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: { uri: string };
    };
    if (id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, object> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { resources: {} },
        serverInfo: { name: 'partner', version: '1' },
      },
      'resources/list': { resources: REMOTE_URIS.map((uri) => ({ name: uri, uri })) },
      'resources/templates/list': {
        resourceTemplates: ['docs://pages/{id}', 'docs://{+rest}'].map((uriTemplate) => ({
          name: uriTemplate,
          uriTemplate,
        })),
      },
      'resources/read': { contents: [{ uri: params?.uri, text: 'remote' }] },
    };
    return Response.json({ jsonrpc: '2.0', id, result: results[method] ?? {} });
  });
}

describe('a resource URI that the server and a remote app name', () => {
  beforeEach(() => {
    lines.length = 0;
    fakeRemote();
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(['the remote app', 'the app of the server'])(
    'is served by the server with %s listed first',
    async (first) => {
      const remote = App.remote('http://partner.test/mcp', { name: 'partner' });
      const server = await FrontMcpInstance.createDirect({
        info: { name: 'desk', version: '1' },
        apps: first === 'the remote app' ? [remote, DocsApp] : [DocsApp, remote],
        logging: { level: LogLevel.Warn, enableConsole: false, transports: [Lines] },
      });
      const read = async (uri: string) => {
        const { contents } = await server.readResource(uri);
        return (contents[0] as { text: string }).text;
      };

      expect(await read('docs://policy')).toBe('own');
      expect(await read('DOCS://policy')).toBe('own');
      expect(await read('docs://pages/7')).toBe('own 7');
      expect(await read('docs://pages/8')).toBe('own 8');
      expect(await read('docs://terms')).toBe('remote');
      expect(await read('docs://other')).toBe('remote');

      const { resources } = await server.listResources();
      const listed = resources.map(({ uri }) => uri).filter((uri) => uri.toLowerCase().startsWith('docs:'));
      expect(listed.sort()).toEqual(['docs://policy', 'docs://terms']);
      await server.listResources();
      expect(
        lines.filter((line) => line.startsWith('Resource URI "docs://pages/7" is registered by both')),
      ).toHaveLength(1);
      expect(
        lines.filter((line) => line.startsWith('Resource URI "docs://policy" is registered by both')),
      ).toHaveLength(1);
      await server.dispose();
    },
  );
});
