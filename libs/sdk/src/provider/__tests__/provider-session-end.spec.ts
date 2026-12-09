import 'reflect-metadata';

import { Provider, type OnSessionEnd } from '../../common';
import ProviderRegistry from '../provider.registry';

function silentLogger() {
  return { warn: jest.fn(), error: jest.fn() };
}

describe('Provider onSessionEnd hooks', () => {
  it('runs onSessionEnd with the session id on the providers of the registry and the registries below', async () => {
    const ended: string[] = [];

    @Provider({ name: 'server-store' })
    class ServerStore implements OnSessionEnd {
      onSessionEnd(sessionId: string) {
        ended.push(`server:${sessionId}`);
      }
    }

    @Provider({ name: 'plugin-store' })
    class PluginStore implements OnSessionEnd {
      async onSessionEnd(sessionId: string) {
        ended.push(`plugin:${sessionId}`);
      }
    }

    const parent = new ProviderRegistry([ServerStore]);
    await parent.ready;
    const child = new ProviderRegistry([PluginStore], parent);
    await child.ready;

    await parent.runSessionEndHooks('session-1', silentLogger());

    expect(ended).toEqual(['server:session-1', 'plugin:session-1']);
  });

  it('runs the hooks of the registries above too, as a server provider seen from an app', async () => {
    const ended: string[] = [];
    const parent = new ProviderRegistry([
      { name: 'server', provide: 'SERVER', useValue: { onSessionEnd: (id: string) => ended.push(`server:${id}`) } },
    ]);
    await parent.ready;
    const child = new ProviderRegistry(
      [{ name: 'app', provide: 'APP', useValue: { onSessionEnd: (id: string) => ended.push(`app:${id}`) } }],
      parent,
    );
    await child.ready;

    await child.runSessionEndHooks('session-5', silentLogger());

    expect(ended).toEqual(['server:session-5', 'app:session-5']);
  });

  it('runs the hook of an instance held by two registries once', async () => {
    const onSessionEnd = jest.fn();
    const shared = { onSessionEnd };
    const parent = new ProviderRegistry([{ name: 'shared', provide: 'SHARED', useValue: shared }]);
    await parent.ready;
    const child = new ProviderRegistry([{ name: 'shared-again', provide: 'SHARED_AGAIN', useValue: shared }], parent);
    await child.ready;

    await parent.runSessionEndHooks('session-2', silentLogger());

    expect(onSessionEnd).toHaveBeenCalledTimes(1);
    expect(onSessionEnd).toHaveBeenCalledWith('session-2');
  });

  it('logs a hook that throws and still runs the others', async () => {
    const after = jest.fn();

    @Provider({ name: 'failing' })
    class Failing implements OnSessionEnd {
      onSessionEnd(): void {
        throw new Error('store is down');
      }
    }

    @Provider({ name: 'after' })
    class After implements OnSessionEnd {
      onSessionEnd(sessionId: string) {
        after(sessionId);
      }
    }

    const logger = silentLogger();
    const registry = new ProviderRegistry([Failing, After]);
    await registry.ready;

    await registry.runSessionEndHooks('session-3', logger);

    expect(after).toHaveBeenCalledWith('session-3');
    expect(logger.warn).toHaveBeenCalledWith('Provider "Failing" failed in onSessionEnd(): store is down');
  });

  it('does not wait past the shutdown hook timeout for a hook that hangs', async () => {
    @Provider({ name: 'hanging' })
    class Hanging implements OnSessionEnd {
      onSessionEnd(): Promise<void> {
        return new Promise(() => undefined);
      }
    }

    const logger = silentLogger();
    const registry = new ProviderRegistry([Hanging], undefined, { shutdownHookTimeoutMs: 20 });
    await registry.ready;

    await registry.runSessionEndHooks('session-4', logger);

    expect(logger.warn).toHaveBeenCalledWith('Provider "Hanging" onSessionEnd() did not finish within 20 ms');
  });
});
