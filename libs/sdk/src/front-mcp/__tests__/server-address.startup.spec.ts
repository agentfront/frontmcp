/**
 * A server that issues its own tokens (local or remote mode) on a listener that accepts any Host from the network,
 * with no configured address, says so once at startup, naming what to set. Any configured address, a loopback bind,
 * or another auth mode says nothing. Such a server also says it takes client assertions for the address the request
 * names, unless `future.strictRequestHost` is set; so does a handler a platform calls, which answers any Host.
 */
import 'reflect-metadata';

import {
  App,
  frontMcpMetadataSchema,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { FrontMcpServerInstance } from '../../server/server.instance';
import { FrontMcpInstance } from '../front-mcp';
import {
  ADDRESS_FROM_REQUEST_HOST_WARNING,
  addressFollowsRequestHost,
  CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING,
  clientAssertionsFollowRequestHost,
} from '../server-address.check';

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

const warnings: string[] = [];

@LogTransport({ name: 'AddressWarningCapture', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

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
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    ...extra,
  } as FrontMcpConfigInput;
}

async function startupWarnings(
  input: FrontMcpConfigInput,
  warning: string = ADDRESS_FROM_REQUEST_HOST_WARNING,
): Promise<string[]> {
  warnings.length = 0;
  const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(input));
  await instance.ready;
  try {
    await instance.start();
  } finally {
    await instance.shutdown();
  }
  return warnings.filter((message) => message === warning);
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

  it('warns once in local mode on a routable bind with no configured address, naming FRONTMCP_PUBLIC_URL', async () => {
    const found = await startupWarnings(config({ mode: 'local' }));

    expect(found).toHaveLength(1);
    expect(found[0]).toContain('FRONTMCP_PUBLIC_URL');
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
  ])('says nothing with %s', async (_label, build) => {
    expect(await startupWarnings(build())).toEqual([]);
  });
});

describe('a server that takes client assertions for the address the request names, at startup', () => {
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

  it('warns once in local mode on a routable bind with no configured address, naming the opt-in', async () => {
    const found = await startupWarnings(config({ mode: 'local' }), CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING);

    expect(found).toHaveLength(1);
    expect(found[0]).toContain('FRONTMCP_PUBLIC_URL');
    expect(found[0]).toContain('future: { strictRequestHost: true }');
  });

  it('warns with auth.expectedAudience alone, since it does not pin the issuer', async () => {
    const found = await startupWarnings(
      config({ mode: 'local', expectedAudience: 'https://mcp.example.com' } as never),
      CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING,
    );

    expect(found).toHaveLength(1);
  });

  it.each<[string, () => FrontMcpConfigInput]>([
    ['future.strictRequestHost', () => config({ mode: 'local' }, { future: { strictRequestHost: true } })],
    [
      'future.strictRequestHost and auth.expectedAudience',
      () =>
        config({ mode: 'local', expectedAudience: 'https://mcp.example.com' } as never, {
          future: { strictRequestHost: true },
        }),
    ],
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
    ['local.issuer', () => config({ mode: 'local', local: { issuer: 'https://mcp.example.com' } } as never)],
    ['public mode', () => config({ mode: 'public' })],
  ])('says nothing about client assertions with %s', async (_label, build) => {
    expect(await startupWarnings(build(), CLIENT_ASSERTION_FROM_REQUEST_HOST_WARNING)).toEqual([]);
  });
});

describe('clientAssertionsFollowRequestHost', () => {
  const server = (anyHost: boolean) => ({ acceptsAnyHostFromNetwork: () => anyHost }) as never;
  const scope = (mode: string, follows: boolean, strict = false) =>
    ({ auth: { options: { mode }, issuerFollowsAnyHost: () => follows, strictRequestHost: strict } }) as never;

  it('is true for local or remote mode whose issuer follows any Host, on a listener or handler that takes any Host', () => {
    expect(clientAssertionsFollowRequestHost(server(true), [scope('local', true)])).toBe(true);
    expect(clientAssertionsFollowRequestHost(undefined, [scope('remote', true)])).toBe(true);
  });

  it('is false with future.strictRequestHost, a configured address, a listener that checks the Host, or other modes', () => {
    expect(clientAssertionsFollowRequestHost(undefined, [scope('local', true, true)])).toBe(false);
    expect(clientAssertionsFollowRequestHost(undefined, [scope('local', false)])).toBe(false);
    expect(clientAssertionsFollowRequestHost(server(false), [scope('local', true)])).toBe(false);
    expect(clientAssertionsFollowRequestHost(undefined, [scope('transparent', true), scope('public', true)])).toBe(
      false,
    );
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
