/**
 * Conformance of push delivery (MCP Events, SEP-3415): `events/stream` under 2026-07-28, read frame by frame from its
 * SSE body. Push over an `initialize` session is covered by `events-client.e2e.spec.ts`. See CONFORMANCE.md for rows.
 */
import * as net from 'node:net';

import { expect, type McpTestClient } from '@frontmcp/testing';

import { eventStreamProblems } from '../../../../libs/sdk/src/__test-utils__/helpers/events-schema.helpers';
import {
  ConformanceServer,
  delay,
  ISO_TIMESTAMP,
  PROTOCOL_20260728,
  SUBSCRIPTION_ID_META,
  waitUntil,
  type OpenStream,
  type WireMessage,
} from './conformance.helpers';

const ACTIVE = 'notifications/events/active';
const EVENT = 'notifications/events/event';
const HEARTBEAT = 'notifications/events/heartbeat';

/** Whether a message is the given notification. */
function isNotification(method: string): (message: WireMessage) => boolean {
  return (message) => message.method === method;
}

describe('Events conformance: push', () => {
  let conformance: ConformanceServer;
  let operator: McpTestClient;
  let topicCount = 0;

  beforeAll(async () => {
    conformance = await ConformanceServer.start();
  }, 60000);

  beforeEach(async () => {
    operator = await conformance.connect('operator');
    await conformance.control(operator, 'conformance_upstream', { action: 'reset' });
  });

  /** Every message of every stream a test opened passes the JSON Schema of the extension. */
  afterEach(async () => {
    const problems = conformance.openStreams.flatMap(({ messages }) => eventStreamProblems(messages));
    await conformance.closeAll();
    expect(problems).toEqual([]);
  });

  afterAll(async () => {
    if (conformance) await conformance.stop();
  });

  /** A topic no other test publishes to. */
  function freshTopic(): string {
    topicCount += 1;
    return `push-topic-${topicCount}`;
  }

  /** Open a stream as a subject and wait for its confirmation. */
  async function openConfirmed(sub: string, params: Record<string, unknown>, id?: number) {
    const stream = await conformance.openStream(await conformance.token(sub), params, id);
    const active = await stream.waitFor(isNotification(ACTIVE));
    return { stream, active };
  }

  /** The notifications of a stream with a method, in order. */
  function notificationsOf(stream: OpenStream, method: string): WireMessage[] {
    return stream.messages.filter(isNotification(method));
  }

  it('confirms with active, then carries only its own event notifications, each tagged with the request id', async () => {
    const topic = freshTopic();
    const { stream, active } = await openConfirmed('ada', { name: 'conformance.emitted', arguments: { topic } }, 41);

    await conformance.control(operator, 'conformance_emit', { topic, count: 2 });
    await conformance.control(operator, 'conformance_emit', { topic: freshTopic() });
    await operator.tools.call('conformance_upstream', { action: 'append' });
    await waitForCount(stream, EVENT, 2);
    await delay(200);

    expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.messages[0]).toBe(active);
    expect(active.params).toEqual({
      cursor: expect.any(String),
      truncated: false,
      heartbeatMs: 400,
      _meta: { [SUBSCRIPTION_ID_META]: 41 },
    });
    expect(notificationsOf(stream, EVENT).map((message) => message.params)).toEqual([
      {
        eventId: expect.any(String),
        name: 'conformance.emitted',
        timestamp: expect.stringMatching(ISO_TIMESTAMP),
        data: { seq: expect.any(Number), topic },
        cursor: expect.any(String),
        _meta: { [SUBSCRIPTION_ID_META]: 41 },
      },
      expect.objectContaining({ data: { seq: expect.any(Number), topic } }),
    ]);
    for (const message of stream.messages) {
      expect(message.method).toMatch(/^notifications\/events\//);
      expect(message.params?.['_meta']).toEqual({ [SUBSCRIPTION_ID_META]: 41 });
    }
  });

  it('sends heartbeats as data frames that carry the cursor, well within 30 seconds, and no SSE comments', async () => {
    const { stream, active } = await openConfirmed('bob', {
      name: 'conformance.emitted',
      arguments: { topic: freshTopic() },
    });

    await delay(1500);

    const heartbeats = notificationsOf(stream, HEARTBEAT);
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);
    for (const heartbeat of heartbeats) {
      expect(heartbeat.params).toMatchObject({ cursor: active.params?.['cursor'] });
    }
    expect(stream.comments).toEqual([]);
  });

  it('grants no heartbeat interval longer than its own', async () => {
    const { active } = await openConfirmed('bob', { name: 'conformance.emitted', heartbeatMs: 60_000 });

    expect(active.params?.['heartbeatMs']).toBe(400);
  });

  it('reports a failing upstream with an error notification, keeps the stream open, and delivers once it recovers', async () => {
    const { stream } = await openConfirmed('carol', { name: 'conformance.replayed' });

    await conformance.control(operator, 'conformance_upstream', { action: 'fail', count: 1 });
    const failure = await stream.waitFor(isNotification('notifications/events/error'));
    await conformance.control(operator, 'conformance_upstream', { action: 'append' });
    const delivered = await stream.waitFor(isNotification(EVENT));

    expect(failure.params).toMatchObject({ error: { code: expect.any(Number), message: expect.any(String) } });
    expect(delivered.params).toMatchObject({ name: 'conformance.replayed', data: { topic: 'default' } });
    expect(stream.ended).toBe(false);
  });

  it('confirms again with truncated and a fresh cursor after a gap, and keeps delivering', async () => {
    const { stream, active } = await openConfirmed('dave', { name: 'conformance.replayed' });

    await conformance.control(operator, 'conformance_upstream', { action: 'gap' });
    await conformance.control(operator, 'conformance_upstream', { action: 'append' });
    const gap = await stream.waitFor((message) => message.method === ACTIVE && message !== active);
    await conformance.control(operator, 'conformance_upstream', { action: 'append', topic: 'after-gap' });
    const delivered = await stream.waitFor(isNotification(EVENT));

    expect(gap.params).toMatchObject({ truncated: true, cursor: expect.any(String) });
    expect(gap.params?.['cursor']).not.toBe(active.params?.['cursor']);
    expect(delivered.params).toMatchObject({ data: { topic: 'after-gap' } });
  });

  it('ends a stream whose reader lost access with terminated, then a final result, and closes it', async () => {
    const { stream } = await openConfirmed('erin', { name: 'conformance.guarded' }, 51);

    await conformance.control(operator, 'conformance_revoke', { sub: 'erin' });
    const terminated = await stream.waitFor(isNotification('notifications/events/terminated'));
    const ended = await stream.waitForEnd();
    await conformance.control(operator, 'conformance_revoke', { sub: 'erin', revoked: false });

    expect(terminated.params).toEqual({
      error: { code: -32024, message: expect.any(String), data: expect.anything() },
      _meta: { [SUBSCRIPTION_ID_META]: 51 },
    });
    expect(stream.messages.at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 51,
      result: { resultType: 'complete', _meta: { [SUBSCRIPTION_ID_META]: 51 } },
    });
    expect(ended).toBe(true);
  });

  it('holds several streams of one reader at once and answers other requests meanwhile', async () => {
    const params = { name: 'conformance.emitted', arguments: { topic: freshTopic() } };
    const opened = await Promise.all([1, 2, 3].map(() => openConfirmed('frank', params)));

    const answered = await operator.tools.call('conformance_upstream', { action: 'append' });

    expect(opened.map(({ active }) => active.params?.['truncated'])).toEqual([false, false, false]);
    expect(answered.isError).toBe(false);
  });

  it('refuses a stream past the limit of a reader with ResourceExhausted, and frees a slot when the client cancels', async () => {
    const params = { name: 'conformance.emitted', arguments: { topic: freshTopic() } };
    const token = await conformance.token('grace');
    const opened = await Promise.all([1, 2, 3].map(() => openConfirmed('grace', params)));

    const refused = await conformance.openStream(token, params);
    const refusal = await refused.waitFor((message) => message.error !== undefined);
    await opened[0].stream.close();
    await delay(200);
    const reopened = await openConfirmed('grace', params);

    expect(refused.response.headers.get('content-type')).toContain('application/json');
    expect(refusal.error).toMatchObject({ code: -32025, data: { limit: 'streams', max: 3 } });
    expect(reopened.active.params?.['truncated']).toBe(false);
  });

  it('answers a stream it cannot open with a JSON-RPC error and opens none', async () => {
    const token = await conformance.token('heidi');

    const unknown = await conformance.openStream(token, { name: 'conformance.removed' });
    const invalid = await conformance.openStream(token, { name: 'conformance.emitted', arguments: { topic: 7 } });
    const unsupported = await conformance.openStream(token, { name: 'conformance.poll-only' });

    for (const refused of [unknown, invalid, unsupported]) {
      expect(refused.response.headers.get('content-type')).toContain('application/json');
    }
    expect((await unknown.waitFor((message) => !!message.error)).error).toMatchObject({
      code: -32023,
      data: { kind: 'event' },
    });
    expect((await invalid.waitFor((message) => !!message.error)).error?.code).toBe(-32602);
    expect((await unsupported.waitFor((message) => !!message.error)).error).toMatchObject({
      code: -32026,
      data: { feature: 'deliveryMode', value: 'push' },
    });
  });

  it('confirms a stream of an event that cannot replay with a null cursor and truncated false', async () => {
    const { active } = await openConfirmed('ivan', { name: 'conformance.unreplayable' });

    expect(active.params).toMatchObject({ cursor: null, truncated: false });
  });

  it.each([
    [1, false],
    [2, false],
    [3, false],
    [4, false],
    [1, true],
    [2, true],
    [3, true],
    [4, true],
  ])('loses no event when a stream breaks after %i notifications (whole reads: %s)', async (count, wholeReads) => {
    const params = { name: 'conformance.replayed', arguments: { wholeReads } };
    await conformance.control(operator, 'conformance_upstream', { action: 'append', count: 3 });
    const seqsOf = (messages: WireMessage[]) =>
      messages.filter(isNotification(EVENT)).map((message) => (message.params?.['data'] as { seq: number }).seq);

    const { stream } = await openConfirmed('judy', { ...params, cursor: '0' });
    await waitForCount(stream, EVENT, 3);
    const received = stream.messages.slice(0, count);
    await stream.close();
    const resumed = await openConfirmed('judy', { ...params, cursor: received.at(-1)?.params?.['cursor'] });
    await resumed.stream.waitFor(isNotification(HEARTBEAT));

    const missing = [1, 2, 3].slice(count - 1);
    const replayed = seqsOf(resumed.stream.messages);
    expect(seqsOf(received)).toEqual([1, 2, 3].slice(0, count - 1));
    expect(replayed).toEqual(wholeReads && missing.length > 0 ? [1, 2, 3] : missing);
    expect(resumed.active.params).toMatchObject({ truncated: false });
  });

  it('confirms a stream before it tells that the first read of the upstream failed', async () => {
    await conformance.control(operator, 'conformance_upstream', { action: 'fail', count: 1 });

    const { stream } = await openConfirmed('ken', { name: 'conformance.replayed', cursor: '0' });
    await stream.waitFor(isNotification('notifications/events/error'));

    expect(stream.messages.slice(0, 2).map(({ method }) => method)).toEqual([ACTIVE, 'notifications/events/error']);
  });

  it('replays from a cursor, leaving out what is older than maxAgeMs and saying truncated', async () => {
    const topic = freshTopic();
    const first = await openConfirmed('judy', { name: 'conformance.emitted', arguments: { topic } });
    await first.stream.close();
    await conformance.control(operator, 'conformance_emit', { topic });
    await delay(400);
    await conformance.control(operator, 'conformance_emit', { topic });

    const { stream, active } = await openConfirmed('judy', {
      name: 'conformance.emitted',
      arguments: { topic },
      cursor: first.active.params?.['cursor'],
      maxAgeMs: 200,
    });
    await waitForCount(stream, EVENT, 1);
    await delay(200);

    expect(active.params).toMatchObject({ truncated: true });
    expect(notificationsOf(stream, EVENT)).toHaveLength(1);
  });

  it('replays every page of an upstream from the same moment, however long the pages take', async () => {
    const maxAgeMs = 2_000;
    // More than the 25 events one check() is asked for
    const total = 30;
    await conformance.control(operator, 'conformance_upstream', { action: 'append', count: total });

    const { stream } = await openConfirmed('judy', {
      name: 'conformance.replayed',
      arguments: { readMs: maxAgeMs },
      cursor: '0',
      maxAgeMs,
    });
    await waitForCount(stream, EVENT, total);

    const seqs = notificationsOf(stream, EVENT).map(({ params }) => (params?.['data'] as { seq: number }).seq);
    expect(seqs).toEqual(Array.from({ length: total }, (_, index) => index + 1));
    expect(notificationsOf(stream, ACTIVE).map(({ params }) => params?.['truncated'])).toEqual([false]);
  });

  /** Wait until a stream holds `count` notifications of a method. */
  async function waitForCount(stream: OpenStream, method: string, count: number): Promise<void> {
    const deadline = Date.now() + 5000;
    while (notificationsOf(stream, method).length < count) {
      if (Date.now() > deadline) throw new Error(`${count} ${method} did not arrive`);
      await delay(20);
    }
  }

  it('loses nothing of a long backlog for a client that begins to read late', async () => {
    const total = 40_000;
    await conformance.control(operator, 'conformance_upstream', { action: 'append', count: total });
    const { hostname, port } = new URL(conformance.baseUrl);
    const params = {
      name: 'conformance.replayed',
      cursor: '0',
      _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728 },
    };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/stream', params });
    const headers = {
      host: `${hostname}:${port}`,
      authorization: `Bearer ${await conformance.token('late')}`,
      'content-type': 'application/json',
      'content-length': body.length,
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_20260728,
      'mcp-method': 'events/stream',
      'mcp-name': 'conformance.replayed',
    };
    const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
    // A plain socket leaves unread what the server sends, which fetch() would take
    const socket = net.connect(Number(port), hostname);
    socket.pause();
    socket.write(`POST / HTTP/1.1\r\n${head.join('')}\r\n${body}`);
    try {
      await delay(3_000);

      let text = '';
      const seqs: number[] = [];
      let gaps = 0;
      socket.on('data', (chunk: Buffer) => {
        const lines = (text + chunk.toString('utf8')).split('\n');
        text = lines.pop() ?? '';
        for (const line of lines.filter((candidate) => candidate.startsWith('data:'))) {
          const { method, params: sent } = JSON.parse(line.slice('data:'.length)) as WireMessage;
          if (method === EVENT) seqs.push((sent?.['data'] as { seq: number }).seq);
          if (sent?.['truncated'] === true) gaps += 1;
        }
      });
      socket.resume();
      await waitUntil(() => gaps > 0 || seqs.length >= total, 60_000);

      expect(gaps).toBe(0);
      expect(seqs).toEqual(Array.from({ length: total }, (_, index) => index + 1));
    } finally {
      socket.destroy();
    }
  }, 90_000);
});
