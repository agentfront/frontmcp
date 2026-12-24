/**
 * `authorize()` of an event with the `channel` option, asked about a Claude Code session: it runs in a request of the
 * caller of that session, with the platform bindings the session keeps.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  event,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type LogRecord,
} from '../../common';
import { RemoteAuthError } from '../../errors';
import { type Scope } from '../../scope/scope.instance';

const ISSUER = 'https://idp.example.com';

@Tool({ name: 'who_asks', inputSchema: {} })
class WhoAsksTool extends ToolContext {
  async execute() {
    return { caller: this.auth.user.sub, region: this.workerEnv?.['REGION'] };
  }
}

/** The request `authorize()` ran in, each time it was asked. */
const asked: unknown[] = [];

const doorOpened = event({
  name: 'door.opened',
  payloadSchema: { door: z.string() },
  channel: true,
  async authorize() {
    asked.push((await this.callTool('who_asks', {})).structuredContent);
  },
});

@App({ id: 'doors', name: 'Doors', tools: [WhoAsksTool], events: [doorOpened] })
class DoorsApp {}

/** Its `authorize()` asks an upstream that knows the caller by the token of their request. */
const safeOpened = event({
  name: 'safe.opened',
  payloadSchema: { safe: z.string() },
  channel: true,
  authorize() {
    throw new RemoteAuthError('safes', 'the caller has no token to forward');
  },
});

@App({ id: 'safes', name: 'Safes', events: [safeOpened] })
class SafesApp {}

const warnings: string[] = [];

@LogTransport({ name: 'DoorsLog', description: 'Keeps what the server warns of' })
class WarningsLog extends LogTransportInterface {
  log({ message }: LogRecord): void {
    warnings.push(message);
  }
}

describe('authorize() asked about a Claude Code session', () => {
  it('runs with the platform bindings the session keeps, also when no request publishes', async () => {
    const inWorker = await createTestFetchServer({
      info: { name: 'doors', version: '1.0.0' },
      apps: [DoorsApp],
      auth: { mode: 'local' } as never,
    });
    const { notifications, events } = inWorker.instance.getScopes()[0] as Scope;
    const notification = jest.fn();
    notifications.registerServer('reader-session', { notification } as never, {});
    notifications.setClientCapabilities('reader-session', { experimental: { 'claude/channel': {} } } as never);
    notifications.setCaller('reader-session', { clientId: 'reader', user: { sub: 'reader', iss: ISSUER } });
    notifications.subscribeResource('reader-session', 'door://north', { REGION: 'eu' });

    await events?.publisher?.publish(doorOpened, { door: 'north' });
    await waitFor(() => notification.mock.calls.length === 1, { interval: 5 });

    expect(asked).toEqual([{ caller: 'reader', region: 'eu' }]);
    await disposeServers([inWorker]);
  });

  it('has no answer when it needs the token of that caller, which a session does not keep', async () => {
    const guarded = await createTestFetchServer({
      info: { name: 'safes', version: '1.0.0' },
      apps: [SafesApp],
      auth: { mode: 'local' } as never,
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningsLog] },
    });
    const { notifications, events } = guarded.instance.getScopes()[0] as Scope;
    const notification = jest.fn();
    notifications.registerServer('reader-session', { notification } as never, {});
    notifications.setClientCapabilities('reader-session', { experimental: { 'claude/channel': {} } } as never);
    notifications.setCaller('reader-session', { clientId: 'reader', user: { sub: 'reader', iss: ISSUER } });
    warnings.length = 0;

    await events?.publisher?.publish(safeOpened, { safe: 'blue' });

    expect(notification).not.toHaveBeenCalled();
    expect(warnings).toEqual(['notifyChannelSessions: event "safe.opened" was not sent to session reader-session...']);
    await disposeServers([guarded]);
  });
});
