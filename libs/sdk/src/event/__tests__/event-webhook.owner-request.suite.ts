/**
 * The methods of an event with webhook subscriptions, on Node's AsyncLocalStorage and on the browser async context.
 *
 * `authorize()`, `match()` and `transform()` are asked about the owner of one subscription, and run in one request of that
 * owner for each publish, which a tool they call runs in too.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import {
  createTestCallers,
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type SeenRequest,
  type TestCallers,
} from '../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import {
  App,
  Event,
  event,
  EventContext,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type EventOccurrenceOf,
  type EventSubscriber,
  type LogRecord,
} from '../../common';
import { RemoteAuthError } from '../../errors';
import { type Scope } from '../../scope/scope.instance';
import { type EventOutbox } from '../delivery/event-outbox';
import type EventRegistry from '../event.registry';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

type Method = 'authorize' | 'match' | 'transform';

interface MethodRun {
  method: Method;
  /** The owner of the subscription the method is asked about. */
  owner: string;
  /** Which object of the event it ran on. */
  object: number;
  /** The request a tool it calls runs in. */
  tool: SeenRequest;
}

const runs: MethodRun[] = [];

let objectsBuilt = 0;

const notePayload = z.object({ text: z.string() });
type Note = z.infer<typeof notePayload>;

@Event({ name: 'note.posted', payloadSchema: notePayload })
class NotePosted extends EventContext<Record<string, unknown>, Note> {
  private readonly object = ++objectsBuilt;

  override async authorize(_args: Record<string, unknown>, { sub }: EventSubscriber) {
    await this.record('authorize', sub);
  }

  override async match(_occurrence: EventOccurrenceOf<Note>, _args: Record<string, unknown>, { sub }: EventSubscriber) {
    await this.record('match', sub);
    return true;
  }

  override async transform(
    occurrence: EventOccurrenceOf<Note>,
    _args: Record<string, unknown>,
    { sub }: EventSubscriber,
  ) {
    const { caller } = await this.record('transform', sub);
    return { ...occurrence, data: { text: `${occurrence.data.text}, for ${caller}` } };
  }

  private async record(method: Method, owner: string): Promise<SeenRequest> {
    const tool = await seenRequest(this);
    runs.push({ method, owner, object: this.object, tool });
    return tool;
  }
}

/** An event with none of the methods. */
const notePinned = event({ name: 'note.pinned', payloadSchema: notePayload });

/** Asks an upstream that knows the caller by the token of their request. */
@Tool({ name: 'crm_access', inputSchema: {} })
class CrmAccessTool extends ToolContext {
  async execute() {
    if (!this.authInfo.token) throw new RemoteAuthError('crm', 'the caller has no token to forward');
    return { allowed: true };
  }
}

const noteShared = event({
  name: 'note.shared',
  payloadSchema: notePayload,
  async authorize() {
    await this.callTool('crm_access', {});
  },
});

@Tool({ name: 'post_note', inputSchema: { text: z.string(), as: z.string() } })
class PostNoteTool extends ToolContext {
  async execute({ text, as }: { text: string; as: string }) {
    const { matched } = await this.events.publish(as, { text });
    return { matched };
  }
}

const warnings: string[] = [];

@LogTransport({ name: 'WebhookNotesLog', description: 'Keeps what the server warns of' })
class WarningsLog extends LogTransportInterface {
  log({ message }: LogRecord): void {
    warnings.push(message);
  }
}

@App({
  id: 'notes',
  name: 'Notes',
  tools: [SeenRequestTool, PostNoteTool, CrmAccessTool],
  events: [NotePosted, notePinned, noteShared],
  providers: [RequestCounter],
})
class NotesApp {}

export function describeWebhookOwnerRequests(runtime: string): void {
  describe(`the methods of an event with webhook subscriptions (${runtime})`, () => {
    let callers: TestCallers;
    let host: WebhookHost;
    let server: TestFetchServer;

    const subscriptions = () => (server.instance.getScopes()[0] as Scope).events?.subscriptions as EventSubscriptions;

    async function ask(caller: string, method: string, params: Record<string, unknown>) {
      const { message } = await rpc20260728(server.handler, method, params, { headers: callers.headersOf(caller) });
      expect(message.error).toBeUndefined();
      expect(message.result?.['isError']).not.toBe(true);
      return message.result ?? {};
    }

    /** Subscribes a caller, and makes the next publish check their access again. */
    async function subscribe(caller: string, name = 'note.posted'): Promise<string> {
      const delivery = { mode: 'webhook', url: host.urlOf(caller), secret: generateStandardWebhookSecret() };
      const { id } = await ask(caller, 'events/subscribe', { name, delivery });
      await subscriptions().store.update(String(id), { lastAuthorizedAt: 0 });
      return String(id);
    }

    /** Stores a subscription as one without `owner`, whose key does not say where its subject begins. */
    async function forgetOwner(id: string): Promise<void> {
      const stored = await subscriptions().store.get(id);
      if (!stored) throw new Error(`subscription ${id} is not stored`);
      const { owner: _owner, ...record } = stored;
      const subscriber = { ...record.subscriber, iss: undefined, claims: {} };
      await subscriptions().store.upsert({ ...record, subscriber, principalKey: 'principal:crm#ada' });
    }

    /** A tool that ada calls publishes; waits for what that queued. */
    async function post(text: string, as = 'note.posted') {
      const expected = host.received.length;
      const result = await ask('ada', 'tools/call', { name: 'post_note', arguments: { text, as } });
      const { matched } = result['structuredContent'] as { matched: number };
      await host.holds(expected + matched);
      return { matched };
    }

    beforeAll(async () => {
      callers = await createTestCallers(['ada', 'ben']);
      host = await startWebhookHost();
      server = await createTestFetchServer({
        info: { name: 'webhook-notes', version: '1.0.0' },
        apps: [NotesApp],
        auth: callers.auth,
        logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningsLog] },
        events: { webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] } },
      });
    });

    afterEach(async () => {
      for (const name of ['note.posted', 'note.pinned', 'note.shared']) {
        for (const { id } of await subscriptions().store.listByEvent(name)) await subscriptions().store.delete(id);
      }
      runs.length = 0;
      host.received.length = 0;
      warnings.length = 0;
    });

    afterAll(async () => {
      await disposeServers([server]);
      await host.close();
    });

    it('run in one request of the owner', async () => {
      await subscribe('ada');
      runs.length = 0;

      await post('hello');

      expect(runs.map(({ method, owner, tool }) => [method, owner, tool.caller])).toEqual([
        ['authorize', 'ada', 'ada'],
        ['match', 'ada', 'ada'],
        ['transform', 'ada', 'ada'],
      ]);
      expect(new Set(runs.map(({ tool }) => tool.requestId)).size).toBe(1);
      expect(host.received.map(({ body }) => body.data?.['text'])).toEqual(['hello, for ada']);
    });

    it('have one event object for each subscription and publish', async () => {
      await subscribe('ada');
      await subscribe('ben');
      runs.length = 0;

      await post('first');
      await post('second');

      const objectsOf = (method: Method) => runs.filter((run) => run.method === method).map(({ object }) => object);
      expect(new Set(objectsOf('match')).size).toBe(4);
      expect(objectsOf('transform')).toEqual(objectsOf('match'));
    });

    it('have a request of their own for each publish', async () => {
      await subscribe('ada');

      await post('first');
      await post('second');

      const [first, second] = runs.filter(({ method }) => method === 'transform');
      expect(second.tool.requestId).not.toBe(first.tool.requestId);
      expect(second.tool.counter).not.toBe(first.tool.counter);
    });

    it('keep the subscription of an owner whose access is known with their token alone, until they refresh it', async () => {
      const id = await subscribe('ada', 'note.shared');

      const whenDue = await post('hello', 'note.shared');
      const kept = await subscriptions().store.get(id);
      const delivery = { mode: 'webhook', url: host.urlOf('ada'), secret: generateStandardWebhookSecret() };
      await ask('ada', 'events/subscribe', { name: 'note.shared', delivery });
      const whenRefreshed = await post('hello again', 'note.shared');

      expect(whenDue.matched).toBe(0);
      expect(kept).toBeDefined();
      expect(warnings).toEqual([`reauthorize: the access of subscription ${id} could not be checked`]);
      expect(whenRefreshed.matched).toBe(1);
      expect(host.received.map(({ body }) => body.data?.['text'])).toEqual(['hello again']);
    });

    it('are followed by every delivery that can be queued, when one cannot', async () => {
      await subscribe('ada', 'note.pinned');
      await subscribe('ben', 'note.pinned');
      const { outbox, publisher } = (server.instance.getScopes()[0] as Scope).events as Required<EventRegistry>;
      jest.spyOn(outbox as EventOutbox, 'enqueue').mockRejectedValueOnce(new Error('the storage is full'));

      await expect(publisher.publish(notePinned, { text: 'hello' })).rejects.toThrow('the storage is full');
      await host.holds(1);

      expect(host.received).toHaveLength(1);
    });

    it('are not needed to deliver to an owner whose stored record does not name them', async () => {
      const id = await subscribe('ada', 'note.pinned');
      await forgetOwner(id);

      await post('hello', 'note.pinned');

      expect(host.received.map(({ subscriber: name }) => name)).toEqual(['ada']);
    });
  });
}
