/**
 * A webhook channel checks who sends each request: with `source.auth` (a signature over the raw body with a
 * timestamp and a replay check, or a bearer secret) and with `source.verify`. A request that fails is answered
 * before `onEvent()` runs, so nothing reaches a session. The route also counts against `throttle.global`.
 */
import 'reflect-metadata';

import { createHmac } from 'node:crypto';
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { useMidRateLimitWindow } from '../../__test-utils__/helpers/rate-limit-window.helpers';
import {
  App,
  Channel,
  ChannelContext,
  LogLevel,
  type ChannelNotification,
  type ChannelWebhookRequest,
  type ChannelWebhookSource,
  type FrontMcpConfigInput,
  type FrontMcpLogger,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { SignedRequestClaims } from '../../signed-request/signed-request.claims';
import type { ChannelInstance } from '../channel.instance';
import { checkWebhookSender, createWebhookMiddleware } from '../sources/webhook.source';

const HMAC_SECRET = 'channel-webhook-signing-secret-0123456789';
const BEARER_SECRET = 'channel-webhook-bearer-secret-0123456789ab';

const received: Array<{ channel: string; request: ChannelWebhookRequest }> = [];
const verified: ChannelWebhookRequest[] = [];
let verifyAnswer: boolean | Error = true;

function webhookChannel(name: string, source: Omit<ChannelWebhookSource, 'type'>) {
  @Channel({ name, source: { type: 'webhook', ...source } })
  class WebhookChannel extends ChannelContext {
    async onEvent(payload: unknown): Promise<ChannelNotification> {
      received.push({ channel: name, request: payload as ChannelWebhookRequest });
      return { content: `${name} got it` };
    }
  }
  return WebhookChannel;
}

const SignedChannel = webhookChannel('signed', { path: '/hooks/signed', auth: { type: 'hmac', secret: HMAC_SECRET } });
const BearerChannel = webhookChannel('bearer', {
  path: '/hooks/bearer',
  auth: { type: 'bearer', secret: BEARER_SECRET },
});
const VerifiedChannel = webhookChannel('verified', {
  path: '/hooks/verified',
  verify: async (request) => {
    verified.push(request);
    if (verifyAnswer instanceof Error) throw verifyAnswer;
    return verifyAnswer;
  },
});
const OpenChannel = webhookChannel('open', { path: '/hooks/open', public: true });
const UncheckedChannel = webhookChannel('unchecked', { path: '/hooks/unchecked' });

@App({ id: 'unchecked', name: 'Unchecked', channels: [UncheckedChannel] })
class UncheckedApp {}

@App({ id: 'hooks', name: 'Hooks', channels: [SignedChannel, BearerChannel, VerifiedChannel, OpenChannel] })
class HooksApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'channel-webhook-auth', version: '1.0.0' },
  apps: [HooksApp],
  logging: { level: LogLevel.Off },
  channels: { enabled: true },
};

function signature(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function now(): string {
  return String(Math.floor(Date.now() / 1000));
}

let node: http.Server | undefined;
let base: string;

async function listen(extra: Pick<FrontMcpConfigInput, 'throttle' | 'logging'> = {}): Promise<void> {
  const app = (await FrontMcpInstance.createHandler({ ...config, ...extra })) as http.RequestListener;
  node = http.createServer(app);
  await new Promise<void>((resolve) => node!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
}

function post(path: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
}

beforeEach(() => {
  received.length = 0;
  verified.length = 0;
  verifyAnswer = true;
});

afterEach(async () => {
  if (!node) return;
  const closing = node;
  node = undefined;
  await new Promise<void>((resolve) => {
    closing.close(() => resolve());
    closing.closeAllConnections();
  });
});

describe('webhook channel with auth: hmac', () => {
  beforeEach(() => listen());

  it('refuses an unsigned request before onEvent runs', async () => {
    const response = await post('/hooks/signed', '{"status":"failed"}');

    expect(response.status).toBe(401);
    expect(received).toEqual([]);
  });

  it('refuses a request signed with another secret', async () => {
    const body = '{"status":"failed"}';
    const timestamp = now();
    const response = await post('/hooks/signed', body, {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature('another-secret-of-at-least-32-characters', timestamp, body),
    });

    expect(response.status).toBe(401);
    expect(received).toEqual([]);
  });

  it('refuses a request whose body is not the one signed', async () => {
    const timestamp = now();
    const response = await post('/hooks/signed', '{"status":"failed"}', {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, '{"status":"ok"}'),
    });

    expect(response.status).toBe(401);
    expect(received).toEqual([]);
  });

  it('refuses a timestamp outside the five-minute window', async () => {
    const body = '{"status":"ok"}';
    const timestamp = String(Math.floor(Date.now() / 1000) - 600);
    const response = await post('/hooks/signed', body, {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, body),
    });

    expect(response.status).toBe(401);
    expect(received).toEqual([]);
  });

  it('delivers a signed request, with the parsed body and the raw bytes that were signed', async () => {
    const body = '{ "status": "ok",  "version": "1.2.3" }';
    const timestamp = now();
    const response = await post('/hooks/signed', body, {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, body),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, channel: 'signed' });
    expect(received).toHaveLength(1);
    expect(received[0].request.body).toEqual({ status: 'ok', version: '1.2.3' });
    expect(Buffer.from(received[0].request.rawBody ?? []).toString('utf8')).toBe(body);
  });

  it('refuses the same signed request sent again', async () => {
    const body = '{"status":"ok"}';
    const timestamp = now();
    const headers = {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, body),
    };

    expect((await post('/hooks/signed', body, headers)).status).toBe(200);
    expect((await post('/hooks/signed', body, headers)).status).toBe(401);
    expect(received).toHaveLength(1);
  });
});

describe('webhook channel with auth: bearer', () => {
  beforeEach(() => listen());

  it('refuses a request without the bearer secret', async () => {
    expect((await post('/hooks/bearer', '{}')).status).toBe(401);
    expect((await post('/hooks/bearer', '{}', { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post('/hooks/bearer', '{}', { authorization: BEARER_SECRET })).status).toBe(401);
    expect(received).toEqual([]);
  });

  it('delivers a request with the bearer secret', async () => {
    const response = await post('/hooks/bearer', '{"status":"ok"}', { authorization: `Bearer ${BEARER_SECRET}` });

    expect(response.status).toBe(200);
    expect(received.map((entry) => entry.channel)).toEqual(['bearer']);
  });

  it('reads the secret as parseBearerToken reads the Authorization header', async () => {
    const source = { auth: { type: 'bearer' as const, secret: 'two word secret' } };
    const logger = { error: jest.fn() } as unknown as FrontMcpLogger;
    const check = (authorization: string) =>
      checkWebhookSender(
        source,
        { headers: { authorization } } as unknown as ChannelWebhookRequest,
        undefined,
        'bearer',
        logger,
      );

    expect(await check('Bearer two word secret')).toBeUndefined();
    expect(await check('bearer \t two word secret ')).toBeUndefined();
    expect(await check('Bearer two word')).toBe('bad secret');
    expect(await check('Bearer ')).toBe('malformed');
    expect(await check('Basic two word secret')).toBe('malformed');
  });
});

describe('webhook channel with verify', () => {
  beforeEach(() => listen());

  it('gives verify the raw body and delivers when it answers true', async () => {
    const body = '{"status":"ok"}';
    const response = await post('/hooks/verified', body, { 'x-provider-signature': 'sig' });

    expect(response.status).toBe(200);
    expect(Buffer.from(verified[0].rawBody ?? []).toString('utf8')).toBe(body);
    expect(verified[0].headers['x-provider-signature']).toBe('sig');
    expect(received.map((entry) => entry.channel)).toEqual(['verified']);
  });

  it('refuses when verify answers false or throws', async () => {
    verifyAnswer = false;
    expect((await post('/hooks/verified', '{}')).status).toBe(401);
    verifyAnswer = new Error('provider check failed');
    expect((await post('/hooks/verified', '{}')).status).toBe(401);
    expect(received).toEqual([]);
  });
});

describe('webhook channel without auth or verify', () => {
  it('refuses to start, naming the channel, its path and the options', async () => {
    const refusal = await FrontMcpInstance.createHandler({ ...config, apps: [UncheckedApp] }).then(
      () => undefined,
      (error: Error) => error.message,
    );

    expect(refusal).toMatch(/Channel "unchecked" .*POST \/hooks\/unchecked from any sender/);
    expect(refusal).toMatch(/source\.auth .*source\.verify .*source\.public: true/);
  });

  it('refuses to start on a server that serves no webhook route too', async () => {
    await expect(FrontMcpInstance.createDirect({ ...config, apps: [UncheckedApp] })).rejects.toThrow(
      /Channel "unchecked" .*from any sender/,
    );
  });

  it('with public: true, delivers any request', async () => {
    await listen();

    const response = await post('/hooks/open', '{"status":"ok"}');

    expect(response.status).toBe(200);
    expect(received.map((entry) => entry.channel)).toEqual(['open']);
  });

  it('with public: true, starts without a warning', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await listen({ logging: { level: LogLevel.Warn } });
      const warnings = warn.mock.calls.map((args) => args.map(String).join(' '));

      expect(warnings.filter((line) => line.includes('from any sender'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('webhook channel and a body whose raw bytes the host did not keep', () => {
  const text = 'status=failed';
  const textHeaders = { 'content-type': 'text/plain', 'content-length': String(text.length) };
  const logger = { verbose: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as FrontMcpLogger;

  async function deliver(
    source: Omit<ChannelWebhookSource, 'type' | 'path'>,
    headers: Record<string, string>,
    { claims }: { claims?: SignedRequestClaims } = {
      claims: new SignedRequestClaims({ serverName: 'hooks', scopeId: 'root' }, logger),
    },
  ) {
    const handled: ChannelWebhookRequest[] = [];
    const channel = { name: 'hooks', handleEvent: async (request: ChannelWebhookRequest) => handled.push(request) };
    const middleware = createWebhookMiddleware(
      channel as unknown as ChannelInstance,
      { type: 'webhook', path: '/hooks', ...source },
      logger,
      claims,
    );
    let status = 0;
    let body: unknown;
    await middleware(
      { body: undefined, headers, method: 'POST' },
      { status: (code) => ((status = code), { json: (answer) => void (body = answer) }) },
    );
    return { status, body, handled };
  }

  it('answers 415 to a signed request instead of checking an empty body', async () => {
    const timestamp = now();
    const signed = {
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, text),
    };

    const { status, handled } = await deliver(
      { auth: { type: 'hmac', secret: HMAC_SECRET } },
      { ...textHeaders, ...signed },
    );

    expect(status).toBe(415);
    expect(handled).toEqual([]);
  });

  it('gives verify no rawBody, so a header check still delivers and a signature check refuses', async () => {
    const seen: Array<Uint8Array | undefined> = [];
    const byHeader = await deliver(
      { verify: (request) => (seen.push(request.rawBody), request.headers['x-api-key'] === 'k') },
      { ...textHeaders, 'x-api-key': 'k' },
    );
    const bySignature = await deliver({ verify: (request) => request.rawBody !== undefined }, textHeaders);

    expect(seen).toEqual([undefined]);
    expect([byHeader.status, bySignature.status]).toEqual([200, 401]);
    expect(byHeader.handled).toHaveLength(1);
    expect(bySignature.handled).toEqual([]);
  });

  it('still delivers it with a bearer secret alone, or without auth or verify', async () => {
    const bearer = await deliver(
      { auth: { type: 'bearer', secret: BEARER_SECRET } },
      {
        ...textHeaders,
        authorization: `Bearer ${BEARER_SECRET}`,
      },
    );
    const open = await deliver({}, textHeaders);

    expect([bearer.status, open.status]).toEqual([200, 200]);
  });

  it('still checks a signed request without a body', async () => {
    const timestamp = now();
    const signed = { 'x-frontmcp-timestamp': timestamp, 'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, '') };

    const { status, handled } = await deliver({ auth: { type: 'hmac', secret: HMAC_SECRET } }, signed);

    expect(status).toBe(200);
    expect(handled).toHaveLength(1);
  });

  it.each([
    ['replayed', 401, 'Unauthorized'],
    ['too many', 429, 'Too many requests; retry later'],
    ['unavailable', 503, 'The request was not taken; sign it again and retry later'],
  ] as const)('delivers nothing when its claim is refused as %s, and answers %i', async (refusal, status, error) => {
    const claims = new SignedRequestClaims({ serverName: 'hooks', scopeId: 'root' }, logger);
    jest.spyOn(claims, 'claim').mockResolvedValue(refusal);
    const timestamp = now();
    const signed = { 'x-frontmcp-timestamp': timestamp, 'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, '') };

    const answer = await deliver({ auth: { type: 'hmac', secret: HMAC_SECRET } }, signed, { claims });

    expect(answer).toEqual({ status, body: { ok: false, error }, handled: [] });
  });

  it('answers 503 to a signed request and delivers nothing when it has nothing to claim it with', async () => {
    const timestamp = now();
    const signed = { 'x-frontmcp-timestamp': timestamp, 'x-frontmcp-signature': signature(HMAC_SECRET, timestamp, '') };

    const answer = await deliver({ auth: { type: 'hmac', secret: HMAC_SECRET } }, signed, {});

    const error = 'The request was not taken; sign it again and retry later';
    expect(answer).toEqual({ status: 503, body: { ok: false, error }, handled: [] });
  });
});

describe('webhook channel under throttle.global', () => {
  useMidRateLimitWindow(60_000);

  it('answers 429 once the global limit is reached, before the channel runs', async () => {
    await listen({ throttle: { enabled: true, global: { maxRequests: 2, windowMs: 60_000, partitionBy: 'ip' } } });

    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await post('/hooks/open', '{}')).status);

    expect(statuses).toEqual([200, 200, 429]);
    expect(received).toHaveLength(2);
  });

  it('counts nothing without throttle.global', async () => {
    await listen({ throttle: { enabled: true } });

    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await post('/hooks/open', '{}')).status);

    expect(statuses).toEqual([200, 200, 200, 200, 200]);
  });
});

describe('webhook channel auth options', () => {
  it('refuses to start with a secret shorter than 32 characters', () => {
    expect(() => webhookChannel('short', { path: '/hooks/short', auth: { type: 'hmac', secret: 'short' } })).toThrow();
  });
});
