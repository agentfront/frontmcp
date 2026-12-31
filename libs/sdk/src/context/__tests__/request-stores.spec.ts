/**
 * Every async store of the SDK and of @frontmcp/auth is one of the group `runOutsideRequest()` and `captureRequest()`
 * work on (`createRequestStore()`): work outside a request sees none of them, and a captured request has them all.
 */
import 'reflect-metadata';

import { globSync } from 'node:fs';
import { resolve } from 'node:path';

import { EncryptedRedisVault, VaultEncryption } from '@frontmcp/auth';
import { type Token } from '@frontmcp/di';
import { captureRequest, readFileSync, runOutsideRequest } from '@frontmcp/utils';

import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { getAgentCallChain, runAsAgent } from '../../agent/agent-call-chain';
import { ChannelInstance } from '../../channel/channel.instance';
import {
  App,
  Channel,
  ChannelContext,
  ChannelKind,
  FrontMcpLogger,
  LogLevel,
  skill,
  type ChannelNotification,
  type EntryOwnerRef,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type ProviderRegistry from '../../provider/provider.registry';
import { createRemoteRequestScopes, withRemoteRequestHeaders } from '../../remote-mcp/remote-request-headers';
import { SkillSessionManager } from '../../skill/session/skill-session.manager';
import { announcesListChangeNow, runListChangeBatch } from '../../surface/list-change-batch';
import { getCallSurface, runOnSurface } from '../call-surface';
import { FrontMcpContext } from '../frontmcp-context';
import { FrontMcpContextStorage } from '../frontmcp-context-storage';
import { getInputScope, runInInputScope } from '../input-scope';
import { getRunningFlow, runAsFlow } from '../running-flow';
import { getRunningTool, runAsTool } from '../running-tool';

/** A store: how work gets a value in it, and whether the calling code sees one. */
interface StoreCase {
  enter(work: () => Promise<void>): Promise<unknown>;
  isSet(): boolean;
  /** Ends the object the store belongs to. */
  close?(): void;
}

const storage = new FrontMcpContextStorage();
const context = new FrontMcpContext({ sessionId: 'session-1', scopeId: 'scope' });

@Channel({ name: 'alerts', source: { type: 'manual' } })
class AlertsChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    return { content: 'alert' };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  channels: [AlertsChannel],
  skills: [skill({ name: 'triage', description: 'Sorts tickets', instructions: 'Read each ticket.' })],
})
class DeskApp {}

/** The store of the event a channel handles, which its contexts read. */
function channelEventStore(): StoreCase {
  let work: () => Promise<void> = async () => undefined;

  class DeskChannel extends ChannelContext {
    async onEvent(): Promise<ChannelNotification> {
      await work();
      return { content: 'handled' };
    }
  }

  const scope = { id: 'scope', runFlow: async () => undefined };
  const providers = {
    getActiveScope: () => scope,
    get: (token: Token) => {
      if (token === FrontMcpContextStorage) return storage;
      if (token === FrontMcpLogger) return createMockLogger();
      throw new Error('not provided');
    },
  } as unknown as ProviderRegistry;
  const channel = new ChannelInstance(
    { kind: ChannelKind.CLASS_TOKEN, provide: DeskChannel, metadata: { name: 'desk', source: { type: 'manual' } } },
    providers,
    { kind: 'app', id: 'desk', ref: DeskChannel } as unknown as EntryOwnerRef,
  );
  // A context made for no event, as a service connection's: it finds the event only in the store
  const service = channel.create({});
  return {
    enter: (fn) => {
      work = fn;
      return channel.handleEvent({});
    },
    isSet: () => service.tryGetContext() !== undefined,
    close: () => channel.close(),
  };
}

function vaultStore(): StoreCase {
  const vault = new EncryptedRedisVault({}, new VaultEncryption({ pepper: 'request-stores-spec' }));
  return {
    enter: async (fn) => vault.runWithContext({ key: new Uint8Array(32), vaultId: 'vault-1' }, fn),
    isSet: () => {
      try {
        return vault['getKey']() !== undefined;
      } catch {
        return false;
      }
    },
  };
}

function skillSessionStore(): StoreCase {
  const manager = new SkillSessionManager();
  return {
    enter: (fn) => manager.runWithSession('session-1', fn),
    isSet: () => manager.getActiveSession() !== undefined,
    close: () => manager.close(),
  };
}

function remoteRequestStore(): StoreCase {
  const scopes = createRemoteRequestScopes();
  return {
    enter: (fn) => withRemoteRequestHeaders(scopes, { 'x-remote': '1' }, fn),
    isSet: () => scopes.getStore() !== undefined,
  };
}

function listChangeBatchStore(): StoreCase {
  const list = { notifyListChanged: () => undefined };
  const lists = { tools: list, resources: list, prompts: list, skills: list };
  return {
    enter: (fn) => runListChangeBatch(lists, fn),
    isSet: () => !announcesListChangeNow(lists, 'tools'),
  };
}

const stores: Record<string, StoreCase> = {
  'the request context': {
    enter: async (fn) => storage.runWithContext(context, fn),
    isSet: () => storage.hasContext(),
  },
  'the running flow': {
    enter: (fn) =>
      runAsFlow({ context, flow: { name: 'desk:flow' }, scope: { id: 'scope', logger: undefined as never } }, fn),
    isSet: () => getRunningFlow(context) !== undefined,
  },
  'the running tool': {
    enter: (fn) => runAsTool({ name: 'export', fullName: 'desk.export' }, fn),
    isSet: () => getRunningTool() !== undefined,
  },
  'the input scope': { enter: (fn) => runInInputScope('call-1', fn), isSet: () => getInputScope() !== undefined },
  'the call surface': { enter: (fn) => runOnSurface('mcp', fn), isSet: () => getCallSurface() !== undefined },
  'the running agents': {
    enter: (fn) => runAsAgent({ id: 'helper', maxCallDepth: 3 }, fn),
    isSet: () => getAgentCallChain().length > 0,
  },
  'the list change batch': listChangeBatchStore(),
  'the skill session': skillSessionStore(),
  'the event a channel handles': channelEventStore(),
  'the headers of a remote call': remoteRequestStore(),
  "the vault's encryption key": vaultStore(),
};

describe('the async stores of a request', () => {
  it.each(Object.keys(stores))('%s: unset outside the request, and set in the captured one', async (name) => {
    const { enter, isSet } = stores[name];
    const seen: Record<string, boolean> = {};

    await enter(async () => {
      const request = captureRequest();
      seen['inside'] = isSet();
      runOutsideRequest(() => {
        seen['outside'] = isSet();
        seen['captured'] = request.run(isSet);
      });
    });

    expect(seen).toEqual({ inside: true, outside: false, captured: true });
    expect(isSet()).toBe(false);
  });

  it.each([
    ['a channel', channelEventStore],
    ['a skill session manager', skillSessionStore],
  ])('of %s leaves the group when its owner closes', async (_owner, storeOf) => {
    const { enter, isSet, close } = storeOf();
    let outside: boolean | undefined;

    close?.();
    await enter(async () => {
      outside = runOutsideRequest(isSet);
    });

    expect(outside).toBe(true);
  });

  it('of the channels and skill sessions of a server are closed when it is disposed', async () => {
    const closeChannel = jest.spyOn(ChannelInstance.prototype, 'close');
    const closeSkillSessions = jest.spyOn(SkillSessionManager.prototype, 'close');
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'request-stores', version: '1.0.0' },
      apps: [DeskApp],
      channels: { enabled: true },
      logging: { level: LogLevel.Off },
    });
    expect(closeChannel).not.toHaveBeenCalled();

    await server.dispose();

    expect(closeChannel).toHaveBeenCalledTimes(1);
    expect(closeSkillSessions).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('are made with createRequestStore() in every library, plugin and adapter', () => {
    const root = resolve(__dirname, '../../../../..');
    const sources = globSync('{libs,plugins,adapters}/*/src/**/*.{ts,tsx}', { cwd: root }).filter(
      (file) => !/\.spec\.tsx?$|[\\/]__tests__[\\/]|[\\/]__test-utils__[\\/]/.test(file),
    );
    const plain = sources.filter((file) => /new AsyncLocalStorage\b/.test(readFileSync(resolve(root, file), 'utf8')));

    expect(sources.length).toBeGreaterThan(1000);
    // createRequestStore() itself, a marker of the MCP SDK boundary that names no caller, and the platform's request,
    // which work that leaves its caller's request still runs in. The outbox keeps which attempt is running in one:
    // itself and the deliveries queued there, no caller, no request and no credential
    expect(plain.sort()).toEqual([
      'libs/protocol/src/mcp-sdk/node-web.ts',
      'libs/sdk/src/event/delivery/event-outbox.ts',
      'libs/utils/src/async-context/cancellable-request.ts',
      'libs/utils/src/async-context/request-stores.ts',
    ]);
  });
});
