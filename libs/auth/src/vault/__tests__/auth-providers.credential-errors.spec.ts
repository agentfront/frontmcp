/**
 * A credential factory, refresh or source that throws (#1675): `this.authProviders` throws
 * `CredentialProviderFailedError` with a fixed message, and logs the error's message only at debug, redacted.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { AuthLogger } from '../../common/auth-logger.interface';
import { CredentialProviderFailedError } from '../../errors/auth-internal.errors';
import type { AuthorizationVault } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import type { CredentialSource } from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { EagerCredentialLoader } from '../credential-loaders/eager-loader';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

const SECRET = 'sk-placeholder-upstream-secret';
const OLD_TOKEN = 'crm-placeholder-old-token';
const caller = { sessionId: 'alice-session', userSub: 'alice', vault: {} as AuthorizationVault };

function recordingLogger() {
  const lines: Array<{ level: keyof AuthLogger; args: unknown[] }> = [];
  const record =
    (level: keyof AuthLogger) =>
    (...args: unknown[]) =>
      void lines.push({ level, args });
  const logger: AuthLogger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
  const aboveDebug = () => JSON.stringify(lines.filter(({ level }) => level !== 'debug'));
  const debug = () => lines.filter(({ level }) => level === 'debug').map(({ args }) => String(args[0]));
  return { logger, lines, aboveDebug, debug };
}

function upstreamError(text: string): Error {
  return Object.assign(new Error(text), { code: 'E_UPSTREAM', status: 401 });
}

async function setUp(source?: CredentialSource) {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const log = recordingLogger();
  const vault = new AuthProvidersVault(storage, { pepper: 'credential-errors-spec' });
  const registry = new AuthProvidersRegistry({
    providers: [
      {
        name: 'broken',
        scope: 'user',
        loading: 'lazy',
        factory: async () => {
          throw upstreamError(`upstream refused api_key=${SECRET}`);
        },
      },
      {
        name: 'crm',
        scope: 'user',
        loading: 'lazy',
        factory: async () => ({ type: 'bearer', token: OLD_TOKEN }),
        refresh: async () => {
          throw upstreamError(`refresh of ${OLD_TOKEN} refused`);
        },
      },
    ],
  });
  const accessor = new AuthProvidersAccessorImpl(
    registry,
    vault,
    new CredentialCache(),
    new LazyCredentialLoader(log.logger),
    caller,
    log.logger,
    { user: { sub: 'alice' } },
    source,
  );
  return { accessor, ...log };
}

describe('a credential factory that throws', () => {
  it('fails get() with a fixed public error, and logs no message above debug', async () => {
    const { accessor, aboveDebug, debug } = await setUp();

    const failure = await accessor.get('broken').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CredentialProviderFailedError);
    const { code, stage, provider, errorId } = failure as CredentialProviderFailedError;
    expect({ code, stage, provider }).toEqual({
      code: 'CREDENTIAL_PROVIDER_FAILED',
      stage: 'factory',
      provider: 'broken',
    });
    expect((failure as Error).message).toBe('The credential of auth provider "broken" could not be loaded');
    expect(aboveDebug()).not.toContain(SECRET);
    expect(aboveDebug()).toContain(errorId);
    expect(aboveDebug()).toContain('"status":401');
    expect(debug()).toContainEqual(expect.stringContaining('upstream refused api_key=[REDACTED]'));
    expect(debug().join('\n')).not.toContain(SECRET);
  });

  it('is logged once by getMany(), which leaves it out of its answer', async () => {
    const { accessor, lines } = await setUp();

    const answered = await accessor.getMany(['broken', 'crm']);

    expect([...answered.keys()]).toEqual(['crm']);
    expect(lines.filter(({ level }) => level === 'warn')).toHaveLength(1);
  });
});

describe('a credential refresh that throws', () => {
  it('answers null and logs the message only at debug, the credential it was given redacted', async () => {
    const { accessor, aboveDebug, debug } = await setUp();
    await accessor.get('crm');

    expect(await accessor.refresh('crm')).toBeNull();

    expect(aboveDebug()).toContain('could not be refreshed');
    expect(aboveDebug()).not.toContain(OLD_TOKEN);
    expect(debug()).toContainEqual(expect.stringContaining('refresh of [REDACTED] refused'));
    expect(debug().join('\n')).not.toContain(OLD_TOKEN);
  });
});

describe('a credential source that throws', () => {
  const failingSource: CredentialSource = {
    get: async () => {
      throw upstreamError(`source refused password=${SECRET}`);
    },
    delete: async () => {
      throw upstreamError(`source refused password=${SECRET}`);
    },
  };

  it('fails get() with the source named, and logs no message above debug', async () => {
    const { accessor, aboveDebug } = await setUp(failingSource);

    const failure = await accessor.get('crm').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CredentialProviderFailedError);
    expect((failure as CredentialProviderFailedError).stage).toBe('source');
    expect(aboveDebug()).not.toContain(SECRET);
  });

  it('fails revoke() the same way', async () => {
    const { accessor, aboveDebug } = await setUp(failingSource);

    const failure = await accessor.revoke('crm').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CredentialProviderFailedError);
    expect(String((failure as Error).message)).not.toContain(SECRET);
    expect(aboveDebug()).not.toContain(SECRET);
  });
});

describe('an eager credential factory that throws', () => {
  it('is reported failed with the replacing error, and logs no message above debug', async () => {
    const log = recordingLogger();
    const registry = new AuthProvidersRegistry({
      providers: [
        {
          name: 'eager-broken',
          scope: 'session',
          loading: 'eager',
          factory: async () => {
            throw upstreamError(`upstream refused token=${SECRET}`);
          },
        },
      ],
    });

    const result = await new EagerCredentialLoader(registry, new CredentialCache(), log.logger).loadForSession(caller);

    expect(result.failed.get('eager-broken')).toBeInstanceOf(CredentialProviderFailedError);
    expect(log.aboveDebug()).not.toContain(SECRET);
    expect(log.debug().join('\n')).not.toContain(SECRET);
  });

  it('reports each failure under the eager provider that failed, also when it failed loading another provider', async () => {
    const crmFailure = new CredentialProviderFailedError('crm', 'factory', { name: 'Error' });
    const registry = new AuthProvidersRegistry({
      providers: ['reporting', 'billing'].map((name) => ({
        name,
        scope: 'session' as const,
        loading: 'eager' as const,
        factory: async () => {
          throw crmFailure;
        },
      })),
    });

    const result = await new EagerCredentialLoader(registry, new CredentialCache()).loadForSession(caller);

    expect([...result.failed.keys()].sort()).toEqual(['billing', 'reporting']);
    expect(result.failed.get('reporting')).toBe(crmFailure);
  });
});
