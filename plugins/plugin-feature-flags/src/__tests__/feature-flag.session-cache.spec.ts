/**
 * `cacheStrategy: 'session'` keeps an answer for every request of a session, not one request.
 *
 * The accessor is built for each request (it is `CONTEXT`-scoped and reads the request's context), so a
 * cache held on the accessor ended with the request: a session cache asked the adapter again on every call.
 */
import type { FrontMcpContext } from '@frontmcp/sdk';

import type { FeatureFlagAdapter } from '../adapters/feature-flag-adapter.interface';
import FeatureFlagPlugin from '../feature-flag.plugin';
import { FeatureFlagSessionCacheToken } from '../feature-flag.symbols';
import type { FeatureFlagPluginOptions } from '../feature-flag.types';
import { FeatureFlagAccessor } from '../providers/feature-flag-accessor.provider';
import { FeatureFlagSessionCache } from '../providers/feature-flag-session-cache';

function adapterAnswering(value: boolean): FeatureFlagAdapter & { evaluateFlags: jest.Mock } {
  return {
    initialize: jest.fn().mockResolvedValue(undefined),
    isEnabled: jest.fn().mockResolvedValue(value),
    getVariant: jest.fn(),
    evaluateFlags: jest.fn(async (keys: string[]) => new Map(keys.map((key) => [key, value]))),
    destroy: jest.fn().mockResolvedValue(undefined),
  };
}

/** A request's context, in the session the server verified (or none). */
function request(sessionId?: string): FrontMcpContext {
  return { sessionId: sessionId ?? 'per-request', authInfo: { clientId: 'client', sessionId } } as never;
}

function options(cacheStrategy: FeatureFlagPluginOptions['cacheStrategy']): FeatureFlagPluginOptions {
  return { adapter: 'static', flags: {}, cacheStrategy, cacheTtlMs: 60_000 } as FeatureFlagPluginOptions;
}

describe('FeatureFlagAccessor session cache', () => {
  it("with cacheStrategy 'session', reuses an answer across the requests of one session", async () => {
    const adapter = adapterAnswering(true);
    const sessions = new FeatureFlagSessionCache();

    await new FeatureFlagAccessor(adapter, request('s-1'), options('session'), sessions).isEnabled('beta');
    await new FeatureFlagAccessor(adapter, request('s-1'), options('session'), sessions).isEnabled('beta');

    expect(adapter.evaluateFlags).toHaveBeenCalledTimes(1);
  });

  it('asks again for another session, and for a caller without a verified session', async () => {
    const adapter = adapterAnswering(true);
    const sessions = new FeatureFlagSessionCache();

    await new FeatureFlagAccessor(adapter, request('s-1'), options('session'), sessions).isEnabled('beta');
    await new FeatureFlagAccessor(adapter, request('s-2'), options('session'), sessions).isEnabled('beta');
    await new FeatureFlagAccessor(adapter, request(), options('session'), sessions).isEnabled('beta');
    await new FeatureFlagAccessor(adapter, request(), options('session'), sessions).isEnabled('beta');

    expect(adapter.evaluateFlags).toHaveBeenCalledTimes(4);
  });

  it("with cacheStrategy 'request', keeps an answer for the request only", async () => {
    const adapter = adapterAnswering(true);
    const sessions = new FeatureFlagSessionCache();

    const first = new FeatureFlagAccessor(adapter, request('s-1'), options('request'), sessions);
    await first.isEnabled('beta');
    await first.isEnabled('beta');
    await new FeatureFlagAccessor(adapter, request('s-1'), options('request'), sessions).isEnabled('beta');

    expect(adapter.evaluateFlags).toHaveBeenCalledTimes(2);
  });

  it('gives the accessors of one plugin instance one session cache', async () => {
    const adapter = adapterAnswering(true);
    const providers = FeatureFlagPlugin.dynamicProviders({
      adapter: 'custom',
      adapterInstance: adapter,
      cacheStrategy: 'session',
      cacheTtlMs: 60_000,
    });
    const cache = providers.find((p) => 'provide' in p && p.provide === FeatureFlagSessionCacheToken) as {
      useValue: FeatureFlagSessionCache;
    };
    const accessor = providers.find((p) => 'name' in p && p.name === 'feature-flags:accessor') as {
      inject: () => readonly unknown[];
      useFactory: (...deps: unknown[]) => FeatureFlagAccessor;
    };

    expect(accessor.inject()).toContain(FeatureFlagSessionCacheToken);
    const config = (providers.find((p) => 'name' in p && p.name === 'feature-flags:config') as { useValue: unknown })
      .useValue;
    await accessor.useFactory(adapter, request('s-1'), config, cache.useValue).isEnabled('beta');
    await accessor.useFactory(adapter, request('s-1'), config, cache.useValue).isEnabled('beta');

    expect(adapter.evaluateFlags).toHaveBeenCalledTimes(1);
  });
});
