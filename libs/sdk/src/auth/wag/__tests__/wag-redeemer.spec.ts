import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import {
  WagRegistry,
  wagRegistryIssuerKey,
  wagRegistryMacKey,
  type WagGrantEntry,
  type WagStore,
} from '@frontmcp/auth';
import type { GuardManager } from '@frontmcp/guard';
import { MemoryStorageAdapter, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

import { FrontMcpLogger } from '../../../common/interfaces/logger.interface';
import { AssertionGrantStartupError, prepareAssertionReplayStore } from '../../assertion-replay-store';
import { WagRedeemer, type WagRedeemerDeps, type WagRedeemerOptions } from '../wag-redeemer';
import { bindStaticWagEntries, checkCompareAndSet } from '../wag-startup';
import type { WagSpan, WagTracer } from '../wag-telemetry';

const ISSUER = 'https://mcp.example.com';
const WIP = 'https://wip.example.com';

class CapturingLogger extends FrontMcpLogger {
  readonly lines: Array<{ level: string; args: unknown[] }> = [];

  child(): FrontMcpLogger {
    return this;
  }

  private capture(level: string) {
    return (...args: unknown[]) => this.lines.push({ level, args });
  }

  get verbose() {
    return this.capture('verbose');
  }

  get debug() {
    return this.capture('debug');
  }

  get info() {
    return this.capture('info');
  }

  get warn() {
    return this.capture('warn');
  }

  get error() {
    return this.capture('error');
  }
}

interface CapturedSpan {
  name: string;
  attributes: Record<string, unknown>;
  status?: { code: number; message?: string };
  ended: boolean;
}

function capturingTracer(spans: CapturedSpan[]): WagTracer {
  return {
    startSpan(name): WagSpan {
      const span: CapturedSpan = { name, attributes: {}, ended: false };
      spans.push(span);
      return {
        setAttribute: (key, value) => (span.attributes[key] = value),
        setStatus: (status) => (span.status = status),
        end: () => (span.ended = true),
      };
    },
  };
}

let key: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
});

async function memory(): Promise<MemoryStorageAdapter> {
  const store = new MemoryStorageAdapter();
  await store.connect();
  return store;
}

function grantAt(iat: number, exp: number, claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ iss: WIP, sub: 'agent-7', aud: ISSUER, jti: 'jti-1', iat, exp, ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'oauth-wag+jwt' })
    .sign(key);
}

function redeemerWith(
  deps: Partial<WagRedeemerDeps> & { clock: { seconds: number }; entry?: Record<string, unknown> },
) {
  const logger = new CapturingLogger();
  const spans: CapturedSpan[] = [];
  const signed: Array<Record<string, unknown>> = [];
  const redeemer = new WagRedeemer(
    {
      grants: {
        issuers: [
          { profile: 'wag', id: 'acme-agents', issuer: WIP, jwks: { keys: [jwk] }, scopes: ['a'], ...deps.entry },
        ],
      } as WagRedeemerOptions['grants'],
      incrementalAuth: false,
    },
    {
      logger,
      store: deps.store ?? (() => memory()),
      limiter: () => Promise.reject(new Error('no limiter in this test')),
      sign: async (claims) => {
        signed.push({ ...claims });
        return 'signed-token';
      },
      issuingServer: {},
      now: () => deps.clock.seconds * 1000,
      tracer: capturingTracer(spans),
      ...(deps.registry !== undefined && { registry: deps.registry }),
      ...(deps.sharedAgentStore !== undefined && { sharedAgentStore: deps.sharedAgentStore }),
      ...(deps.limiter !== undefined && { limiter: deps.limiter }),
      ...(deps.verifierDeps !== undefined && { verifierDeps: deps.verifierDeps }),
    },
  );
  return { redeemer, logger, spans, signed };
}

const request = (assertion: string) => ({ assertion, resource: ISSUER, audience: ISSUER, issuer: ISSUER });

describe('WagRedeemer replay', () => {
  it('accepts at exp - 5 and refuses the replay at exp + 20, inside the clock tolerance', async () => {
    const store = await memory();
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 60;
    const clock = { seconds: exp - 5 };
    const { redeemer } = redeemerWith({ clock, store: async () => store });
    const assertion = await grantAt(iat, exp);

    expect(await redeemer.redeem(request(assertion))).toEqual({
      token: { access_token: 'signed-token', token_type: 'Bearer', expires_in: 300, scope: 'a' },
    });
    clock.seconds = exp + 20;
    const replay = await redeemer.redeem(request(assertion));
    expect(replay).toMatchObject({ refusal: { status: 400, body: { error: 'invalid_grant' } } });
    expect(JSON.stringify(replay)).toContain('already redeemed');
  });

  it('keeps the record at least until exp + 30', async () => {
    const store = await memory();
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 60;
    const clock = { seconds: exp - 5 };
    const { redeemer } = redeemerWith({ clock, store: async () => store });
    await redeemer.redeem(request(await grantAt(iat, exp)));

    const keys = await store.keys('wag-jti:*');
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^wag-jti:[a-z0-9-]{1,64}:[A-Za-z0-9_-]{43}$/);
    expect(await store.ttl(keys[0])).toBeGreaterThanOrEqual(exp + 30 - clock.seconds);
  });

  it('answers 503 with Retry-After and issues nothing when the store fails', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const failing = await memory();
    jest.spyOn(failing, 'setIfAbsent').mockRejectedValue(new Error('connection reset'));
    const { redeemer, logger, signed } = redeemerWith({ clock: { seconds: iat }, store: async () => failing });

    const result = await redeemer.redeem(request(await grantAt(iat, iat + 60)));
    expect(result).toEqual({
      refusal: {
        status: 503,
        body: { error: 'temporarily_unavailable', error_description: expect.any(String) },
        retryAfterSeconds: 5,
      },
    });
    expect(signed).toEqual([]);
    expect(
      logger.lines.some((line) => line.level === 'error' && String(line.args[0]).includes('connection reset')),
    ).toBe(true);
  });

  it('answers a registry record that fails its checks with 503, as a failed read, never invalid_grant', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const store = await memory();
    await store.set(wagRegistryIssuerKey(WIP), '{"body":"{}","mac":"AAAA"}');
    const registry = new WagRegistry({
      store,
      macKey: wagRegistryMacKey(new TextEncoder().encode('a-jwt-secret-of-at-least-thirty-two-bytes')),
      options: { admins: [] },
      staticEntries: [],
      maxAccessTokenTtlSeconds: 3600,
    });
    const { redeemer, logger, signed } = redeemerWith({
      clock: { seconds: iat },
      registry,
      entry: { match: { claim: 'workspace', value: 'static' } },
    });

    const result = await redeemer.redeem(request(await grantAt(iat, iat + 60)));
    expect(result).toMatchObject({ refusal: { status: 503, body: { error: 'temporarily_unavailable' } } });
    expect(signed).toEqual([]);
    // A grant the static entry matches needs no stored record
    const staticGrant = await grantAt(iat, iat + 60, { jti: 'jti-static', workspace: 'static' });
    expect(await redeemer.redeem(request(staticGrant))).toMatchObject({ token: { access_token: 'signed-token' } });
    expect(
      logger.lines.some(
        (line) =>
          line.level === 'error' && String(line.args[0]).includes('registry record of this issuer cannot be read'),
      ),
    ).toBe(true);
  });

  it('never falls back to memory when the store has no conditional write', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const kv = await memory();
    const noConditionalWrite: WagStore = {
      get: (name) => kv.get(name),
      exists: (name) => kv.exists(name),
      incr: (name) => kv.incr(name),
      decr: (name) => kv.decr(name),
      keys: (pattern) => kv.keys(pattern),
      mget: (names) => kv.mget(names),
      set: async () => {
        throw new StorageNotSupportedError('set ifNotExists', 'kv');
      },
    };
    const { redeemer } = redeemerWith({ clock: { seconds: iat }, store: async () => noConditionalWrite });
    const result = await redeemer.redeem(request(await grantAt(iat, iat + 60)));
    expect(result).toMatchObject({ refusal: { status: 503 } });
  });

  it('admits agents under maxAgents through the shared store when replay is kept per instance', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const shared = await memory();
    const instance = () =>
      redeemerWith({
        clock: { seconds: iat },
        entry: { maxAgents: 1 },
        store: memory,
        sharedAgentStore: async () => shared,
      }).redeemer;
    const [first, second] = [instance(), instance()];

    expect(await first.redeem(request(await grantAt(iat, iat + 60, { sub: 'agent-a', jti: 'a' })))).toMatchObject({
      token: { access_token: 'signed-token' },
    });
    expect(await second.redeem(request(await grantAt(iat, iat + 60, { sub: 'agent-b', jti: 'b' })))).toMatchObject({
      refusal: { status: 400 },
    });
    expect(await second.redeem(request(await grantAt(iat, iat + 60, { sub: 'agent-a', jti: 'c' })))).toMatchObject({
      token: { access_token: 'signed-token' },
    });
  });
});

describe('WagRedeemer checks after verification', () => {
  it('counts a verified grant against the entry budget before its proof is compared', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const checkRateLimit = jest.fn(async () => ({ allowed: true }));
    const { redeemer } = redeemerWith({
      clock: { seconds: iat },
      entry: { rateLimit: { maxRequests: 10 } },
      limiter: async () => ({ checkRateLimit }) as unknown as GuardManager,
    });

    const answer = await redeemer.redeem(request(await grantAt(iat, iat + 60, { cnf: { jkt: 'other-key' } })));

    expect(answer).toMatchObject({ refusal: { status: 400 } });
    expect(checkRateLimit).toHaveBeenCalledTimes(1);
  });

  it('refuses a grant whose deadline passed while the policy ran, and issues nothing', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 60;
    const clock = { seconds: exp + 29 };
    const { redeemer, spans, signed } = redeemerWith({
      clock,
      entry: {
        policy: () => {
          clock.seconds = exp + 31;
          return undefined;
        },
      },
    });

    const answer = await redeemer.redeem(request(await grantAt(iat, exp)));

    expect(answer).toMatchObject({ refusal: { status: 400, body: { error: 'invalid_grant' } } });
    expect(spans[0].attributes['frontmcp.wag.reason']).toBe('expired');
    expect(signed).toEqual([]);
  });
});

describe('WagRedeemer pending entries', () => {
  const JWKS_URI = `${WIP}/jwks`;
  const SECRET = new TextEncoder().encode('a-jwt-secret-of-at-least-thirty-two-bytes');

  const discovery = {
    resolveHost: async () => ({ allowed: true, reason: '', addresses: [{ address: '93.184.216.34', family: 4 }] }),
    fetchFor: () => async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const routes: Record<string, unknown> = {
        [`${WIP}/.well-known/openid-configuration`]: { issuer: WIP, jwks_uri: JWKS_URI },
        [JWKS_URI]: { keys: [jwk] },
      };
      const body = routes[url];
      if (body === undefined) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };

  // The static entry takes other grants, so these reach the stored entry
  const elsewhere = { match: { claim: 'workspace', value: 'static-only' } };

  async function pendingEntry(store: StorageAdapter) {
    const registry = new WagRegistry({
      store,
      macKey: wagRegistryMacKey(SECRET),
      options: { admins: [] },
      staticEntries: [],
      maxAccessTokenTtlSeconds: 3600,
      production: false,
    });
    const { activationValue } = await registry.add(
      { sub: 'admin-of-a', kind: 'person', tenant: 'a', registryAdmin: false, confirm: async () => true },
      { id: 'acme', issuer: WIP, discovery: true },
    );
    return { registry, activationValue: activationValue as string };
  }

  it('keeps an entry pending when the grant carrying its activation value is refused after verification', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const store = await memory();
    const { registry, activationValue } = await pendingEntry(store);
    const { redeemer, signed } = redeemerWith({
      clock: { seconds: iat },
      registry,
      verifierDeps: discovery,
      entry: elsewhere,
    });

    const assertion = await grantAt(iat, iat + 60, { aud_tenant: activationValue, cnf: { jkt: 'other-key' } });
    const answer = await redeemer.redeem(request(assertion));

    expect(answer).toMatchObject({ refusal: { status: 400 } });
    expect(signed).toEqual([]);
    expect(registry.statusOf((await registry.entriesFor(WIP))[0] as WagGrantEntry)).toBe('pending');

    const accepted = await redeemer.redeem(request(await grantAt(iat, iat + 60, { aud_tenant: activationValue })));
    expect(accepted).toHaveProperty('token');
    expect(registry.statusOf((await registry.entriesFor(WIP))[0] as WagGrantEntry)).toBe('active');
  });

  it('answers 503 when the activation cannot read the registry record', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const store = await memory();
    const { registry, activationValue } = await pendingEntry(store);
    jest.spyOn(registry, 'activate').mockRejectedValue(new Error('connection reset'));
    const { redeemer, signed } = redeemerWith({
      clock: { seconds: iat },
      registry,
      verifierDeps: discovery,
      entry: elsewhere,
    });

    const answer = await redeemer.redeem(request(await grantAt(iat, iat + 60, { aud_tenant: activationValue })));

    expect(answer).toMatchObject({ refusal: { status: 503, body: { error: 'temporarily_unavailable' } } });
    expect(signed).toEqual([]);
  });
});

describe('WagRedeemer agent cap', () => {
  it('asks the platform to retry while another request admits the same agent, and logs no error', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const store = await memory();
    const { redeemer, logger, signed } = redeemerWith({
      clock: { seconds: iat },
      store: async () => store,
      entry: { maxAgents: 1 },
    });
    jest.spyOn(store, 'get').mockImplementation(async (name) => (name.startsWith('wag-agent:') ? 'reserving:x' : null));

    const result = await redeemer.redeem(request(await grantAt(iat, iat + 60)));
    expect(result).toMatchObject({
      refusal: { status: 503, body: { error: 'temporarily_unavailable' }, retryAfterSeconds: 5 },
    });
    expect(signed).toEqual([]);
    expect(await store.keys('wag-jti:*')).toEqual([]);
    expect(logger.lines.some((line) => line.level === 'error')).toBe(false);
  });

  it('admits a new agent after a leaked count and refuses the next one at the limit', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const store = await memory();
    await store.set('wag-agent-count:acme-agents', '1');
    const { redeemer } = redeemerWith({ clock: { seconds: iat }, store: async () => store, entry: { maxAgents: 1 } });

    expect(await redeemer.redeem(request(await grantAt(iat, iat + 60)))).toHaveProperty('token');
    const second = await redeemer.redeem(request(await grantAt(iat, iat + 60, { sub: 'agent-8', jti: 'jti-2' })));
    expect(second).toMatchObject({ refusal: { status: 400, body: { error: 'invalid_grant' } } });
    expect(JSON.stringify(second)).toContain('raise the limit');
  });
});

describe('WagRedeemer telemetry', () => {
  it('records one span and one audit line per redemption', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, spans, logger } = redeemerWith({ clock: { seconds: iat } });
    await redeemer.redeem(request(await grantAt(iat, iat + 60)));

    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      name: 'frontmcp.auth.wag.redeem',
      ended: true,
      attributes: {
        'frontmcp.wag.outcome': 'accepted',
        'frontmcp.wag.entry': 'acme-agents',
        'frontmcp.wag.iss': WIP,
        'frontmcp.wag.sub': 'agent-7',
        'frontmcp.wag.resource': ISSUER,
        'frontmcp.wag.jti_sha256': expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        'frontmcp.wag.key_fetch_ms': expect.any(Number),
      },
    });
    const audits = logger.lines.filter((line) => line.args[0] === 'WAG redemption');
    expect(audits).toHaveLength(1);
    expect(audits[0].level).toBe('info');
  });

  it('marks the span of a refusal as an error, with its reason', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, spans, logger } = redeemerWith({ clock: { seconds: iat } });
    await redeemer.redeem(request(await grantAt(iat, iat + 60, { aud: 'https://elsewhere.example' })));

    expect(spans[0].status).toEqual({ code: 2, message: 'wrong_audience' });
    expect(spans[0].attributes['frontmcp.wag.reason']).toBe('wrong_audience');
    expect(logger.lines.filter((line) => line.args[0] === 'WAG redemption').map((line) => line.level)).toEqual([
      'warn',
    ]);
  });

  it('audits the refusal of a grant whose iss and sub are not strings, without them', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, spans, logger, signed } = redeemerWith({ clock: { seconds: iat } });
    const assertion = await grantAt(iat, iat + 60, { sub: { toString: 0 }, iss: ['x'] });

    const answer = await redeemer.redeem(request(assertion));

    expect(answer).toMatchObject({ refusal: { status: 400, body: { error: 'invalid_grant' } } });
    expect(signed).toEqual([]);
    expect(spans[0].ended).toBe(true);
    const audit = logger.lines.find((line) => String(line.args[0]).startsWith('WAG redemption'));
    expect(audit?.args[1]).toEqual(expect.objectContaining({ outcome: 'refused' }));
    expect(audit?.args[1]).not.toHaveProperty('sub');
    expect(audit?.args[1]).not.toHaveProperty('iss');
  });

  it('refuses a grant whose scope claim is not a string with invalid_claim, and issues nothing', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, spans, signed } = redeemerWith({ clock: { seconds: iat } });

    const answer = await redeemer.redeem(request(await grantAt(iat, iat + 60, { scope: ['a'] })));

    expect(answer).toMatchObject({ refusal: { status: 400, body: { error: 'invalid_grant' } } });
    expect(spans[0].attributes['frontmcp.wag.reason']).toBe('invalid_claim');
    expect(signed).toEqual([]);
  });

  it('answers a policy that rejects with null as policy_failed, with 503 and nothing issued', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, spans, signed } = redeemerWith({
      clock: { seconds: iat },
      entry: { policy: () => Promise.reject(null) },
    });

    const answer = await redeemer.redeem(request(await grantAt(iat, iat + 60)));

    expect(answer).toMatchObject({ refusal: { status: 503 } });
    expect(spans[0].attributes['frontmcp.wag.reason']).toBe('policy_failed');
    expect(signed).toEqual([]);
  });

  it('answers a policy that throws an object with no text form as policy_failed, with 503', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, signed } = redeemerWith({
      clock: { seconds: iat },
      entry: {
        policy: () => {
          throw Object.create(null);
        },
      },
    });

    const answer = await redeemer.redeem(request(await grantAt(iat, iat + 60)));

    expect(answer).toMatchObject({ refusal: { status: 503 } });
    expect(signed).toEqual([]);
  });

  it('writes the unverified sub escaped and cut to 256 characters', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { redeemer, logger } = redeemerWith({ clock: { seconds: iat } });
    await redeemer.redeem(request(await grantAt(iat, iat + 60, { sub: `a\nb${'x'.repeat(400)}`, aud: 'https://x' })));
    const audit = logger.lines.find((line) => line.args[0] === 'WAG redemption');
    const sub = (audit?.args[1] as Record<string, string>)['sub'];
    expect(sub.startsWith('a\\nb')).toBe(true);
    expect(sub.length).toBeLessThanOrEqual(259);
  });
});

describe('prepareAssertionReplayStore', () => {
  const kvAdapter = async (): Promise<StorageAdapter> => {
    const kv = await memory();
    jest.spyOn(kv, 'setIfAbsent').mockRejectedValue(new StorageNotSupportedError('setIfAbsent', 'kv'));
    jest.spyOn(kv, 'set').mockRejectedValue(new StorageNotSupportedError('set ifNotExists', 'kv'));
    return kv;
  };

  it('refuses a store without a conditional write unless allowPerInstanceReplay is set', async () => {
    const logger = new CapturingLogger();
    await expect(
      prepareAssertionReplayStore({
        persistent: await kvAdapter(),
        allowPerInstanceReplay: false,
        deployment: 'standalone',
        logger,
        createMemory: memory,
      }),
    ).rejects.toBeInstanceOf(AssertionGrantStartupError);
  });

  it('uses memory with one warning when allowPerInstanceReplay is set for a store without a conditional write', async () => {
    const logger = new CapturingLogger();
    const store = await prepareAssertionReplayStore({
      persistent: await kvAdapter(),
      allowPerInstanceReplay: true,
      deployment: 'standalone',
      logger,
      createMemory: memory,
    });
    expect(store).toBeInstanceOf(MemoryStorageAdapter);
    expect(logger.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });

  it.each(['serverless', 'distributed'])('refuses memory in a %s deployment unless allowed', async (deployment) => {
    // Without a token storage, and with one that a host configured as memory
    for (const persistent of [undefined, await memory()]) {
      const logger = new CapturingLogger();
      const setup = { persistent, deployment, logger, createMemory: memory };
      const refused = prepareAssertionReplayStore({ ...setup, allowPerInstanceReplay: false });
      await expect(refused).rejects.toThrow(deployment);
      await prepareAssertionReplayStore({ ...setup, allowPerInstanceReplay: true });
      expect(logger.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
    }
  });

  it('warns once, naming the deployment, for memory in a single-instance deployment', async () => {
    const logger = new CapturingLogger();
    await prepareAssertionReplayStore({
      persistent: undefined,
      allowPerInstanceReplay: false,
      deployment: 'standalone',
      logger,
      createMemory: memory,
    });
    const warnings = logger.lines.filter((line) => line.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0].args[0])).toContain('standalone');
  });

  it('keeps a persistent store with a conditional write, silently', async () => {
    const logger = new CapturingLogger();
    const persistent = await memory();
    // A shared store (Redis, SQLite) with a conditional write
    const shared = {
      get: (name: string) => persistent.get(name),
      set: (name: string, value: string, options?: { ttlSeconds?: number; ifNotExists?: boolean }) =>
        persistent.set(name, value, options),
      setIfAbsent: (name: string, value: string, options?: { ttlSeconds?: number }) =>
        persistent.setIfAbsent(name, value, options),
    } as unknown as StorageAdapter;
    const store = await prepareAssertionReplayStore({
      persistent: shared,
      allowPerInstanceReplay: false,
      deployment: 'distributed',
      logger,
      createMemory: memory,
    });
    expect(store).toBe(shared);
    expect(logger.lines).toEqual([]);
  });
});

describe('checkCompareAndSet', () => {
  it('refuses a store without compare-and-set, naming the entry that sets maxAgents', async () => {
    const store = await memory();
    await expect(checkCompareAndSet(store, 'acme')).resolves.toBeUndefined();

    jest.spyOn(store, 'setIfEquals').mockRejectedValue(new StorageNotSupportedError('setIfEquals', 'custom adapter'));
    await expect(checkCompareAndSet(store, 'acme')).rejects.toThrow("auth.assertionGrants entry 'acme' sets maxAgents");
  });
});

describe('bindStaticWagEntries', () => {
  const entry = { profile: 'wag' as const, id: 'acme', issuer: WIP, jwks: { keys: [] } };

  /** A KV-like store: no conditional write, but plain reads and writes. */
  const kvBindingStore = async (): Promise<StorageAdapter> => {
    const kv = await memory();
    const plainSet = kv.set.bind(kv);
    jest.spyOn(kv, 'setIfAbsent').mockRejectedValue(new StorageNotSupportedError('setIfAbsent', 'kv'));
    jest.spyOn(kv, 'set').mockImplementation(async (name, value, options) => {
      if (options?.ifNotExists) throw new StorageNotSupportedError('set ifNotExists', 'kv');
      return plainSet(name, value, options);
    });
    return kv;
  };

  it('refuses an id bound to another issuer', async () => {
    const setup = { store: await memory(), allowPerInstanceReplay: false, logger: new CapturingLogger() };
    await bindStaticWagEntries(setup, [entry]);
    await expect(bindStaticWagEntries(setup, [{ ...entry, issuer: 'https://other.example.com' }])).rejects.toThrow(
      /already bound/,
    );
  });

  it('refuses a store without a conditional write unless allowPerInstanceReplay is set', async () => {
    const setup = { store: await kvBindingStore(), allowPerInstanceReplay: false, logger: new CapturingLogger() };
    await expect(bindStaticWagEntries(setup, [entry])).rejects.toThrow(/no conditional write/);
  });

  it('with allowPerInstanceReplay, says once that the binding is not atomic and still refuses a changed id', async () => {
    const logger = new CapturingLogger();
    const setup = { store: await kvBindingStore(), allowPerInstanceReplay: true, logger };
    await bindStaticWagEntries(setup, [entry, { ...entry, id: 'other' }]);
    expect(logger.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
    await expect(bindStaticWagEntries(setup, [{ ...entry, issuer: 'https://other.example.com' }])).rejects.toThrow(
      /already bound/,
    );
  });

  it('with allowPerInstanceReplay, lets only one of two instances starting at once with other settings use an id', async () => {
    const store = await kvBindingStore();
    const instance = () => ({ store, allowPerInstanceReplay: true, logger: new CapturingLogger() });
    const outcomes = await Promise.allSettled([
      bindStaticWagEntries(instance(), [entry]),
      bindStaticWagEntries(instance(), [{ ...entry, issuer: 'https://other.example.com' }]),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === 'rejected')).toMatchObject({
      reason: expect.objectContaining({ message: expect.stringMatching(/already bound/) }),
    });
  });
});
