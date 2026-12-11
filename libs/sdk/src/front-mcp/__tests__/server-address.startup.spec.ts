/**
 * A server that issues its own tokens (local or remote mode) on a listener that accepts any Host from the network,
 * with no configured address, refuses to start, naming what to set (BC2-170). Any configured address, a loopback
 * bind, or another auth mode starts.
 */
import 'reflect-metadata';

import { App, frontMcpMetadataSchema, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpServerInstance } from '../../server/server.instance';
import { FrontMcpInstance } from '../front-mcp';
import { addressFollowsRequestHost } from '../server-address.check';

// No listener opens here, so nothing loads the HTTP transport for one.
jest.mock('../../transport/streamable-http-preload', () => ({ loadStreamableHttpTransportOnStart: () => undefined }));

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const ENV_KEYS = [
  'JWT_SECRET',
  'FRONTMCP_BIND_ADDRESS',
  'FRONTMCP_PUBLIC_URL',
  'FRONTMCP_PUBLIC_HOST',
  'FRONTMCP_ALLOWED_HOSTS',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function config(auth: FrontMcpConfigInput['auth'], extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth,
    http: { port: 0 },
    logging: { level: LogLevel.Off, enableConsole: false },
    ...extra,
  } as FrontMcpConfigInput;
}

async function start(input: FrontMcpConfigInput): Promise<void> {
  const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(input));
  await instance.ready;
  try {
    await instance.start();
  } finally {
    await instance.shutdown();
  }
}

describe('a server with no configured address, at startup', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env['JWT_SECRET'] = 'x'.repeat(64);
    process.env['FRONTMCP_BIND_ADDRESS'] = 'all';
    jest.spyOn(FrontMcpServerInstance.prototype, 'start').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('refuses to start in local mode on a routable bind with no configured address, naming FRONTMCP_PUBLIC_URL', async () => {
    await expect(start(config({ mode: 'local' }))).rejects.toMatchObject({
      code: 'SERVER_ADDRESS_REQUIRED',
      message: expect.stringContaining('Set FRONTMCP_PUBLIC_URL'),
    });
    expect(FrontMcpServerInstance.prototype.start).not.toHaveBeenCalled();
  });

  it.each<[string, () => FrontMcpConfigInput]>([
    [
      'a loopback bind',
      () => {
        process.env['FRONTMCP_BIND_ADDRESS'] = 'loopback';
        return config({ mode: 'local' });
      },
    ],
    [
      'FRONTMCP_PUBLIC_URL',
      () => {
        process.env['FRONTMCP_PUBLIC_URL'] = 'https://mcp.example.com';
        return config({ mode: 'local' });
      },
    ],
    [
      'FRONTMCP_PUBLIC_HOST',
      () => {
        process.env['FRONTMCP_PUBLIC_HOST'] = 'mcp.example.com';
        return config({ mode: 'local' });
      },
    ],
    ['local.issuer', () => config({ mode: 'local', local: { issuer: 'https://mcp.example.com' } } as never)],
    ['expectedAudience', () => config({ mode: 'local', expectedAudience: 'https://mcp.example.com' } as never)],
    [
      'allowedHosts',
      () =>
        config({ mode: 'local' }, {
          http: { port: 0, security: { dnsRebindingProtection: { allowedHosts: ['mcp.example.com'] } } },
        } as Partial<FrontMcpConfigInput>),
    ],
    [
      'FRONTMCP_ALLOWED_HOSTS',
      () => {
        process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';
        return config({ mode: 'local' });
      },
    ],
    ['public mode', () => config({ mode: 'public' })],
  ])('starts with %s', async (_label, build) => {
    await expect(start(build())).resolves.toBeUndefined();
    expect(FrontMcpServerInstance.prototype.start).toHaveBeenCalled();
  });
});

describe('addressFollowsRequestHost', () => {
  const server = (anyHost: boolean) => ({ acceptsAnyHostFromNetwork: () => anyHost }) as never;
  const scope = (mode: string, follows: boolean) =>
    ({ auth: { options: { mode }, addressFollowsRequest: () => follows } }) as never;

  it('is true for local or remote mode whose address follows the request, on a listener that accepts any Host', () => {
    expect(addressFollowsRequestHost(server(true), [scope('local', true)])).toBe(true);
    expect(addressFollowsRequestHost(server(true), [scope('public', true), scope('remote', true)])).toBe(true);
  });

  it('is false for a listener that checks the Host, a configured address, other modes, or a host without the check', () => {
    expect(addressFollowsRequestHost(server(false), [scope('local', true)])).toBe(false);
    expect(addressFollowsRequestHost(server(true), [scope('local', false)])).toBe(false);
    expect(addressFollowsRequestHost(server(true), [scope('public', true), scope('transparent', true)])).toBe(false);
    expect(addressFollowsRequestHost(server(true), [{ auth: undefined } as never])).toBe(false);
    expect(addressFollowsRequestHost({} as never, [scope('local', true)])).toBe(false);
  });
});
