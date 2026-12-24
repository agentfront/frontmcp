import { createRequestStore } from '@frontmcp/utils';

import type { AuthorizationVault } from '../../session';
import type { NormalizedProviderConfig } from '../auth-providers.registry';
import type { CredentialFactoryContext } from '../auth-providers.types';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

/** A provider whose factory waits until `release()`, then hands each caller a token naming its session and user. */
function heldProvider() {
  const calls: CredentialFactoryContext[] = [];
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const config: NormalizedProviderConfig = {
    name: 'github',
    scope: 'session',
    loading: 'lazy',
    cacheTtl: 0,
    required: false,
    factory: async (context) => {
      calls.push(context);
      await released;
      return { type: 'bearer', token: `${context.sessionId}/${context.userSub ?? 'anonymous'}` };
    },
  };
  return { config, calls, release };
}

function callerContext(sessionId: string, userSub?: string): CredentialFactoryContext {
  return { sessionId, userSub, vault: {} as AuthorizationVault };
}

function tokenOf(resolved: Awaited<ReturnType<LazyCredentialLoader['load']>>): string | undefined {
  return resolved?.credential.type === 'bearer' ? resolved.credential.token : undefined;
}

describe('LazyCredentialLoader in-flight loads', () => {
  it('share one factory call between concurrent loads of one provider for one caller', async () => {
    const loader = new LazyCredentialLoader();
    const { config, calls, release } = heldProvider();

    const first = loader.load(config, callerContext('session-a', 'alice'));
    const second = loader.load(config, callerContext('session-a', 'alice'));
    release();

    expect((await Promise.all([first, second])).map(tokenOf)).toEqual(['session-a/alice', 'session-a/alice']);
    expect(calls).toHaveLength(1);
  });

  it('never hand one caller the credential loading for another session', async () => {
    const loader = new LazyCredentialLoader();
    const { config, calls, release } = heldProvider();

    const alice = loader.load(config, callerContext('session-a', 'alice'));
    const bob = loader.load(config, callerContext('session-b', 'bob'));
    release();

    expect((await Promise.all([alice, bob])).map(tokenOf)).toEqual(['session-a/alice', 'session-b/bob']);
    expect(calls).toHaveLength(2);
  });

  it('never hand one user the credential loading for another user of the same session id', async () => {
    const loader = new LazyCredentialLoader();
    const { config, release } = heldProvider();

    const alice = loader.load(config, callerContext('shared', 'alice'));
    const bob = loader.load(config, callerContext('shared', 'bob'));
    release();

    expect((await Promise.all([alice, bob])).map(tokenOf)).toEqual(['shared/alice', 'shared/bob']);
  });

  it('share one factory call of a global provider between callers, and give it none of them', async () => {
    const loader = new LazyCredentialLoader();
    const { config, calls, release } = heldProvider();
    const global = { ...config, scope: 'global' as const };

    const alice = loader.load(global, callerContext('session-a', 'alice'));
    const bob = loader.load(global, callerContext('session-b', 'bob'));
    const loadingForCarol = loader.isLoading('github', callerContext('session-c', 'carol'));
    release();

    expect((await Promise.all([alice, bob])).map(tokenOf)).toEqual(['undefined/anonymous', 'undefined/anonymous']);
    expect(calls).toEqual([{ vault: expect.anything(), metadata: undefined }]);
    expect(loadingForCarol).toBe(true);
  });

  it('report a load in flight for its caller only, until it settles', async () => {
    const loader = new LazyCredentialLoader();
    const { config, release } = heldProvider();
    const alice = callerContext('session-a', 'alice');

    const loading = loader.load(config, alice);
    const during = [loader.isLoading('github', alice), loader.isLoading('github', callerContext('session-b', 'bob'))];
    release();
    await loading;

    expect({ during, after: loader.isLoading('github', alice) }).toEqual({ during: [true, false], after: false });
  });
});

describe('the request a LazyCredentialLoader calls a provider in', () => {
  const request = createRequestStore<string>();
  const calledIn: Array<[string, string | undefined]> = [];

  const provider = (scope: NormalizedProviderConfig['scope'], refresh = true): NormalizedProviderConfig => {
    const call = (what: string) => async () => {
      calledIn.push([what, request.getStore()]);
      await Promise.resolve();
      calledIn.push([what, request.getStore()]);
      return { type: 'bearer' as const, token: what };
    };
    return {
      name: 'github',
      scope,
      loading: 'lazy',
      cacheTtl: 0,
      required: false,
      factory: call('factory'),
      ...(refresh && { refresh: call('refresh') }),
    };
  };

  /** Loads the credential, then refreshes it, in the request of `alice`. */
  async function loadAndRefresh(config: NormalizedProviderConfig): Promise<void> {
    const loader = new LazyCredentialLoader();
    const context = callerContext('session-a', 'alice');
    await request.run('alice', async () => {
      await loader.load(config, context);
      await loader.refresh(config, { ...context, existingCredential: { type: 'bearer', token: 'old' } });
    });
  }

  beforeEach(() => {
    calledIn.length = 0;
  });

  it.each(['user', 'session'] as const)("is the caller's for a %s credential", async (scope) => {
    await loadAndRefresh(provider(scope));

    expect(calledIn).toEqual([
      ['factory', 'alice'],
      ['factory', 'alice'],
      ['refresh', 'alice'],
      ['refresh', 'alice'],
    ]);
  });

  it("is none for a global one, the server's own", async () => {
    await loadAndRefresh(provider('global'));

    expect(calledIn).toEqual([
      ['factory', undefined],
      ['factory', undefined],
      ['refresh', undefined],
      ['refresh', undefined],
    ]);
  });

  it('is none for a global one its factory loads again on a refresh', async () => {
    await loadAndRefresh(provider('global', false));

    expect(calledIn).toEqual(Array.from({ length: 4 }, () => ['factory', undefined]));
  });
});
