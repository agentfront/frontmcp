/**
 * `this.fetch()` with `credentials: { provider }` sends a provider's credential only to the origins the provider lists in
 * `origins`, and nowhere for a provider without them (#1693, BC2-010).
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const sent: Array<{ url: string; authorization: string | null; connectedTo?: string[] }> = [];
const pinnedContentTypes: Array<string | null> = [];

/** Where each host under the wildcard origin resolves to. */
const dnsAnswers: Record<string, string> = {
  'eu.files.crm.example': '203.0.113.10',
  'metadata.files.crm.example': '169.254.169.254',
  'intranet.files.crm.example': '10.0.0.8',
};

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return {
    ...actual,
    pinnedFetch:
      (addresses: Array<{ address: string }>) =>
      async (input: string | URL, init: { headers?: HeadersInit } = {}) => {
        sent.push({
          url: String(input),
          authorization: new Headers(init.headers).get('authorization'),
          connectedTo: addresses.map(({ address }) => address),
        });
        pinnedContentTypes.push(new Headers(init.headers).get('content-type'));
        return new Response('{}');
      },
  };
});

@Tool({ name: 'call', inputSchema: { url: z.string(), provider: z.string() } })
class CallTool extends ToolContext {
  async execute({ url, provider }: { url: string; provider: string }) {
    try {
      await this.fetch(url, { credentials: { provider } });
      return { refused: null };
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) };
    }
  }
}

@Tool({ name: 'post_text', inputSchema: { url: z.string() } })
class PostTextTool extends ToolContext {
  async execute({ url }: { url: string }) {
    const response = await this.fetch(url, { method: 'POST', body: 'hello', credentials: { provider: 'crm' } });
    return { url: response.url, cloneUrl: response.clone().url, redirected: response.redirected };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CallTool, PostTextTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'OriginNotices', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const bearerProvider = (name: string, origins?: string[]): CredentialProviderConfig => ({
  name,
  scope: 'global',
  loading: 'lazy',
  factory: async () => ({ type: 'bearer', token: `${name}-token` }),
  ...(origins && { origins }),
});

const originalFetch = globalThis.fetch;
let server: DirectMcpServer;

function startServer(
  providers: CredentialProviderConfig[],
  egress: { allow?: string[]; deny?: string[] } = { allow: ['127.0.0.1'] },
): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'fetch-provider-origins', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    authProvidersVault: { providers },
    fetch: { egress },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
}

async function call(url: string, provider = 'crm'): Promise<unknown> {
  return ((await server.callTool('call', { url, provider })).structuredContent as { refused: unknown }).refused;
}

beforeAll(async () => {
  const dns = jest.requireActual<typeof import('node:dns')>('node:dns');
  jest.spyOn(dns.promises, 'lookup').mockImplementation((async (hostname: string) => {
    const address = dnsAnswers[hostname];
    if (!address) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    return [{ address, family: 4 }];
  }) as unknown as typeof dns.promises.lookup);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    return new Response('{}');
  }) as typeof fetch;
  server = await startServer([
    bearerProvider('crm', ['https://api.crm.example', 'https://*.files.crm.example', 'http://127.0.0.1:8080']),
    bearerProvider('legacy'),
  ]);
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await server.dispose();
});

beforeEach(() => {
  sent.length = 0;
});

describe('a provider with origins', () => {
  it('sends its credential to a listed origin and to a subdomain a wildcard names', async () => {
    expect(await call('https://api.crm.example/contacts')).toBeNull();
    expect(await call('https://eu.files.crm.example/f/1')).toBeNull();

    expect(sent).toEqual([
      { url: 'https://api.crm.example/contacts', authorization: 'Bearer crm-token' },
      { url: 'https://eu.files.crm.example/f/1', authorization: 'Bearer crm-token', connectedTo: ['203.0.113.10'] },
    ]);
  });

  it('answers as fetch does through the checked addresses: the response URL, and text/plain for a string body', async () => {
    pinnedContentTypes.length = 0;
    const answer = await server.callTool('post_text', { url: 'https://eu.files.crm.example/upload' });

    expect(answer.structuredContent).toEqual({
      url: 'https://eu.files.crm.example/upload',
      cloneUrl: 'https://eu.files.crm.example/upload',
      redirected: false,
    });
    expect(pinnedContentTypes).toEqual(['text/plain;charset=UTF-8']);
  });

  it('refuses a host a wildcard names when it resolves to a private or link-local address, or does not resolve', async () => {
    expect(await call('https://metadata.files.crm.example/latest')).toContain('resolves to a loopback, private');
    expect(await call('https://intranet.files.crm.example/')).toContain('resolves to a loopback, private');
    expect(await call('https://gone.files.crm.example/')).toContain('could not be resolved');
    expect(sent).toEqual([]);
  });

  it('refuses any other origin, and sends nothing', async () => {
    expect(await call('https://other.example/steal')).toContain('is not sent to https://other.example');
    expect(await call('http://api.crm.example/contacts')).toContain('is not sent to http://api.crm.example');
    expect(await call('https://files.crm.example/')).toContain('is not sent to');
    expect(sent).toEqual([]);
  });

  it('refuses a loopback, private or link-local address it does not list exactly', async () => {
    for (const url of [
      'http://127.0.0.1:9000/',
      'http://localhost/',
      'http://10.0.0.5/',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
    ]) {
      expect(await call(url)).toContain('is not sent to');
    }
    expect(await call('http://127.0.0.1:8080/health')).toBeNull();
    expect(sent.map(({ url }) => url)).toEqual(['http://127.0.0.1:8080/health']);
  });
});

describe('a provider with origins, on a server whose fetch.egress denies an address', () => {
  let denying: DirectMcpServer;

  beforeAll(async () => {
    denying = await startServer([bearerProvider('crm', ['https://*.files.crm.example'])], {
      deny: ['203.0.113.0/24'],
    });
  });

  afterAll(async () => {
    await denying.dispose();
  });

  it('refuses a host a wildcard names when it resolves to the denied address, and sends nothing', async () => {
    const answer = await denying.callTool('call', { url: 'https://eu.files.crm.example/f/1', provider: 'crm' });

    expect((answer.structuredContent as { refused: unknown }).refused).toContain(
      'eu.files.crm.example resolves to 203.0.113.10, listed in fetch.egress.deny (203.0.113.0/24)',
    );
    expect(sent).toEqual([]);
  });
});

describe('a provider without origins', () => {
  it('sends its credential nowhere through this.fetch(), naming origins', async () => {
    expect(await call('https://anywhere.example/', 'legacy')).toBe(
      'fetch(): the credential of auth provider "legacy" is not sent to https://anywhere.example: the provider lists ' +
        'no origins; set origins in its authProvidersVault entry to the origins its credential is for',
    );
    expect(sent).toEqual([]);
  });

  it('is not named at startup: a provider read only through get() or headers() needs no origins', () => {
    expect(warnings.filter((line) => line.includes('origins'))).toEqual([]);
  });
});

describe('an origins entry that is not an origin', () => {
  it('stops the server from starting', async () => {
    await expect(startServer([bearerProvider('crm', ['https://api.crm.example/path'])])).rejects.toThrow(
      /origins entry "https:\/\/api.crm.example\/path" is not an origin/,
    );
  });
});
