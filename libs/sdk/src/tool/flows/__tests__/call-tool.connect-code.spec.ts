/**
 * A tool, or a plugin in it, that throws `ToolCredentialsRequiredError` with a connect page and the confirmation code
 * the page asks for (`confirmations`): a client that shows forms is shown the code first, and the model then gets the
 * link, as for a tool with `authProviders`. The tool does not run again for it.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { base64urlDecode, base64urlEncode, signData } from '@frontmcp/utils';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { connect, type ConnectOptions } from '../../../direct';
import { ToolCredentialsRequiredError } from '../../../errors';
import { answeredRefusalOf } from '../tool-credentials.gate';

const PAGES = {
  crm: { url: 'http://127.0.0.1/oauth/connect?token=crm', code: 'K7QM-2XRA' },
  mail: { url: 'http://127.0.0.1/oauth/connect?token=mail', code: 'W3NP-8HTD' },
};
type Provider = keyof typeof PAGES;

const FORM_ONLY = { elicitation: { form: {} } };

let runs = 0;
let connected = false;
/** When the page of the tool's refusal expires, for a page whose link is signed; the pages above carry no link. */
let pageExpiresAt: number | undefined;

function pageOf(provider: Provider): { url: string; code: string } {
  if (pageExpiresAt === undefined) return PAGES[provider];
  const link = signData({ provider, exp: pageExpiresAt }, { secret: 'connect-code-test-secret-of-32-bytes' });
  const url = `http://127.0.0.1/oauth/connect?token=${base64urlEncode(new TextEncoder().encode(link))}`;
  return { ...PAGES[provider], url };
}

const inputSchema = {
  providers: z.array(z.enum(['crm', 'mail'])).default(['crm']),
  viaFail: z.boolean().default(false),
};

@Tool({ name: 'sync_contacts', inputSchema, idempotent: true })
class SyncContactsTool extends ToolContext {
  async execute({ providers, viaFail }: { providers: Provider[]; viaFail: boolean }) {
    runs += 1;
    if (connected) return { runs };
    const refusal = new ToolCredentialsRequiredError({
      toolId: 'sync_contacts',
      providers,
      confirmations: Object.fromEntries(providers.map((provider) => [provider, pageOf(provider)])),
    });
    if (viaFail) this.fail(refusal);
    throw refusal;
  }
}

@Tool({ name: 'sync_everything', inputSchema: {} })
class SyncEverythingTool extends ToolContext {
  async execute() {
    return (await this.callTool('sync_contacts', {})).structuredContent;
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SyncContactsTool, SyncEverythingTool] })
class DeskApp {}

beforeEach(() => {
  runs = 0;
  connected = false;
  pageExpiresAt = undefined;
});

const config = (): FrontMcpConfigInput => ({
  info: { name: 'connect-code', version: '1.0.0' },
  apps: [DeskApp],
  elicitation: { enabled: true },
  logging: { level: LogLevel.Off },
});

describe('a tool that asks for a credential with a confirmation code, in a 2025-11-25 session', () => {
  async function callWith(options: ConnectOptions, name = 'sync_contacts', args: Record<string, unknown> = {}) {
    const client = await connect(config(), options);
    try {
      return JSON.stringify(await client.callTool(name, args));
    } finally {
      await client.close();
    }
  }

  it.each([
    ['sync_contacts', {}],
    ['sync_contacts', { viaFail: true }],
    ['sync_everything', {}],
  ])('shows the code in a form, then gives the model the link (%s %j)', async (name, args) => {
    const shown: string[] = [];
    const answer = await callWith(
      {
        capabilities: FORM_ONLY,
        onElicitation: async ({ mode, message }) => {
          shown.push(`${mode}: ${message}`);
          return { action: 'accept' };
        },
      },
      name,
      args,
    );

    expect(shown).toEqual([expect.stringMatching(/^form: To connect crm for "sync_contacts", .* K7QM-2XRA\./)]);
    expect(answer).toContain(PAGES.crm.url);
    expect(answer).not.toContain(PAGES.crm.code);
    expect(answer).not.toContain('gives no link');
    expect(runs).toBe(1);
  });

  it('gives no link when the user declines the code, or when the client shows no form', async () => {
    const declining: ConnectOptions = { capabilities: FORM_ONLY, onElicitation: async () => ({ action: 'decline' }) };
    for (const options of [declining, {}]) {
      const answer = await callWith(options);

      expect(answer).not.toContain('/oauth/connect');
      expect(answer).toContain('use one that supports elicitation');
    }
    expect(runs).toBe(2);
  });
});

describe('a tool that asks for a credential with a confirmation code, on 2026-07-28', () => {
  interface Result {
    isError?: boolean;
    inputRequests?: Record<string, { params: { mode: string; message: string } }>;
    requestState?: string;
    structuredContent?: { runs: number };
    _meta?: Record<string, unknown>;
  }
  type Answers = Partial<Record<Provider, 'accept' | 'decline'>>;

  let server: TestFetchServer;
  let token: string;

  beforeAll(async () => {
    const issuer = await createTestJwtIssuer('http://127.0.0.1:9');
    server = await createTestFetchServer({
      ...config(),
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks, discoveryEnabled: false },
        requireAudience: false,
      },
    });
    token = await issuer.sign({}, 'alice');
  });

  afterAll(() => server.instance.disposeScopes());

  async function call(args: Record<string, unknown>, params: Record<string, unknown> = {}, key?: string) {
    const { message }: { message: JsonRpcMessage } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'sync_contacts', arguments: args, ...params },
      {
        capabilities: FORM_ONLY,
        headers: { authorization: `Bearer ${token}` },
        ...(key !== undefined && { meta: { 'frontmcp/idempotency-key': key } }),
      },
    );
    return message.result as Result;
  }

  /** The retry of `asked`, with an answer to the question of each provider in `answers`. */
  function retryOf(asked: Result, answers: Answers) {
    const keys = Object.keys(asked.inputRequests ?? {});
    const inputResponses = Object.fromEntries(
      Object.entries(answers).map(([provider, action]) => [
        keys.find((key) => key.startsWith(`connect-code-${provider}-`)),
        { action },
      ]),
    );
    return { inputResponses, requestState: asked.requestState };
  }

  it('asks to show the code, and the retry gives the model the link without running the tool again', async () => {
    const asked = await call({});
    const questions = Object.values(asked.inputRequests ?? {});
    const [state] = (asked.requestState ?? '').split('.');

    expect(questions).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ mode: 'form', message: expect.stringContaining(PAGES.crm.code) }),
      }),
    ]);
    expect(new TextDecoder().decode(base64urlDecode(state))).not.toContain(PAGES.crm.code);

    const answered = await call({}, retryOf(asked, { crm: 'accept' }));

    expect(answered).toMatchObject({ isError: true, _meta: { providers: ['crm'], authUrl: PAGES.crm.url } });
    expect(JSON.stringify(answered)).not.toContain(PAGES.crm.code);
    expect(runs).toBe(1);
  });

  it('runs the tool for new links when the retry comes as the links are about to expire', async () => {
    const asked = await call({});
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now + 9 * 60_000 + 1);
    try {
      const again = await call({}, retryOf(asked, { crm: 'accept' }));

      expect(runs).toBe(2);
      expect(JSON.stringify(again)).not.toContain('gives no link');
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['runs the tool for a new link when less than a minute of the link is left', 50_000, 2],
    ['gives the link again while it has longer left', 70_000, 1],
  ])('%s, however old the question is', async (_case, left, expectedRuns) => {
    pageExpiresAt = Date.now() + 120_000;
    const asked = await call({});
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now + 120_000 - left);
    try {
      await call({}, retryOf(asked, { crm: 'accept' }));

      expect(runs).toBe(expectedRuns);
    } finally {
      clock.mockRestore();
    }
  });

  it('asks for every page in one round, and gives the links of the codes the user accepted', async () => {
    const providers = ['crm', 'mail'];
    const asked = await call({ providers });
    expect(Object.keys(asked.inputRequests ?? {})).toHaveLength(2);

    const answered = await call({ providers }, retryOf(asked, { crm: 'decline', mail: 'accept' }));

    expect(answered).toMatchObject({ isError: true, _meta: { providers, authUrl: PAGES.mail.url } });
    expect(JSON.stringify(answered)).toContain('The connect page of crm asks for a confirmation code');
    expect(JSON.stringify(answered)).not.toContain(PAGES.crm.url);
    expect(runs).toBe(1);
  });

  it('asks again when the retry leaves a question open', async () => {
    const providers = ['crm', 'mail'];
    const first = await call({ providers });
    const second = await call({ providers }, retryOf(first, { crm: 'accept' }));
    expect(Object.values(second.inputRequests ?? {})).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ message: expect.stringContaining('W3NP-8HTD') }) }),
    ]);

    const answered = await call({ providers }, retryOf(second, { mail: 'accept' }));

    expect(answered).toMatchObject({ isError: true, _meta: { providers, authUrl: PAGES.crm.url } });
    expect(JSON.stringify(answered)).not.toContain('gives no link');
  });

  it('frees the idempotency key with the refusal, so the call repeated with it runs once the user connected', async () => {
    const asked = await call({}, {}, 'sync-1');
    const answered = await call({}, retryOf(asked, { crm: 'accept' }), 'sync-1');
    expect(answered._meta).toMatchObject({ authUrl: PAGES.crm.url });
    connected = true;

    const repeated = await call({}, {}, 'sync-1');
    const replayed = await call({}, {}, 'sync-1');

    expect([repeated.structuredContent, replayed.structuredContent]).toEqual([{ runs: 2 }, { runs: 2 }]);
    expect(replayed._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
  });
});

describe('answeredRefusalOf', () => {
  it.each([
    ['gives the carried refusal before its links run out', { usableUntil: Date.now() + 60_000 }, true],
    ['gives none once they have', { usableUntil: Date.now() - 1 }, false],
    ['gives none when a state of an earlier version does not say until when', {}, false],
  ])('%s', (_title, until, isGiven) => {
    const { url } = PAGES.crm;
    const carried = {
      toolId: 'sync_contacts',
      providers: ['crm'],
      confirmations: { crm: { url, code: '' } },
      ...until,
    };

    const refusal = answeredRefusalOf({ carried: () => JSON.stringify(carried), hasAnswer: () => true } as never);

    expect(refusal !== undefined).toBe(isGiven);
  });
});
