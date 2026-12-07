/**
 * Races (#1677): concurrent `get` + `revoke`, `rotate` + `rotate`, a connect page submitted twice, and N refreshes of a
 * credential whose refresh token rotates, on one instance and on two instances that share a store.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig, type CredentialSource } from '@frontmcp/auth';
import { type StorageAdapter } from '@frontmcp/utils';

import {
  apiKey,
  connectLinkOf,
  keyOf,
  memoryStore,
  serverOn,
  type Caller,
  type ServerInstance,
} from './vault-suites.helpers';

const alice: Caller = { sub: 'alice' };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Holds the first call that passes it until it is opened, and says when that call arrived. */
interface Gate {
  arrived: Promise<void>;
  open(): void;
  pass(): Promise<void>;
}

function gate(): Gate {
  let arrive = () => undefined as void;
  let release = () => undefined as void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (release = resolve));
  let passed = false;
  return {
    arrived,
    open: release,
    pass: async () => {
      if (passed) return;
      passed = true;
      arrive();
      await opened;
    },
  };
}

/** Gates the test sets on the provider's factory and on its connect page's `verify`. */
const gates: { factory?: Gate; verify?: Gate } = {};

const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async () => {
    await gates.factory?.pass();
    return apiKey('from-factory');
  },
  connect: {
    label: 'CRM API key',
    verify: async ({ value }) => {
      await gates.verify?.pass();
      return { ok: true, credential: apiKey(value) };
    },
  },
};

type OAuth = { type: 'oauth'; accessToken: string; tokenType: string; scopes: string[]; refreshToken?: string };

/** An identity provider that rotates refresh tokens: each one works once, and the refresh issues the next. */
const idp = { calls: 0, current: 'rt-0', seen: [] as Array<string | undefined> };

const github: CredentialProviderConfig = {
  name: 'github',
  scope: 'user',
  loading: 'lazy',
  factory: async () => null,
  refresh: async ({ existingCredential }) => {
    const refreshToken = (existingCredential as OAuth | undefined)?.refreshToken;
    idp.seen.push(refreshToken);
    await sleep(20);
    if (refreshToken !== idp.current) throw new Error('refresh token already used');
    idp.calls++;
    idp.current = `rt-${idp.calls}`;
    return {
      type: 'oauth',
      accessToken: `at-${idp.calls}`,
      tokenType: 'Bearer',
      scopes: [],
      refreshToken: idp.current,
    };
  },
};

/** One instance, or two that share one store. */
async function instances(count: 1 | 2): Promise<{ storage: StorageAdapter; servers: ServerInstance[] }> {
  const storage = await memoryStore();
  const servers = Array.from({ length: count }, () => serverOn(storage, [crm, github]));
  return { storage, servers };
}

/** What the vault keeps for alice's provider, read past every cache. */
async function keptKey(server: ServerInstance, provider = 'crm'): Promise<string | null> {
  const credential = await server.vault.getCredential('principal:alice', provider, 'user', 'alice');
  if (!credential) return null;
  return credential.type === 'api_key'
    ? credential.key
    : credential.type === 'oauth'
      ? (credential.refreshToken ?? '')
      : '';
}

beforeEach(() => {
  delete gates.factory;
  delete gates.verify;
  Object.assign(idp, { calls: 0, current: 'rt-0', seen: [] });
});

/** Settles once a change on `server` found the caller's change lock held by another instance. */
function waitingForChangeLock(server: ServerInstance): Promise<void> {
  return new Promise((resolve) => {
    const take = server.vault.lockChanges.bind(server.vault);
    jest.spyOn(server.vault, 'lockChanges').mockImplementation(async (...args) => {
      const lock = await take(...args);
      if (lock === null) resolve();
      return lock;
    });
  });
}

describe.each([1, 2] as const)('vault races on %s instance(s) sharing a store', (count) => {
  it('keeps nothing after a revoke that runs while a get loads the credential', async () => {
    const { servers } = await instances(count);
    const [first, last] = [servers[0], servers[count - 1]];
    gates.factory = gate();

    const loading = first.accessor(alice).then((accessor) => keyOf(accessor, 'crm'));
    await gates.factory.arrived;
    await (await last.accessor(alice)).revoke('crm');
    gates.factory.open();

    expect(await loading).toBeNull();
    expect(await keptKey(first)).toBeNull();
  });

  it('keeps nothing after a revoke that runs with a get of the kept credential', async () => {
    const { servers } = await instances(count);
    const [first, last] = [servers[0], servers[count - 1]];
    await (await first.accessor(alice)).set('crm', apiKey('kept'));

    const [read] = await Promise.all([
      first.accessor(alice).then((accessor) => keyOf(accessor, 'crm')),
      last.accessor(alice).then((accessor) => accessor.revoke('crm')),
    ]);

    expect([null, 'kept']).toContain(read);
    expect(await keptKey(first)).toBeNull();
  });

  it('keeps one of two concurrent rotations, the same one on every instance', async () => {
    const { servers } = await instances(count);
    const [first, last] = [servers[0], servers[count - 1]];
    await (await first.accessor(alice)).set('crm', apiKey('k1'));

    await Promise.all([
      first.accessor(alice).then((accessor) => accessor.rotate('crm', apiKey('k2'))),
      last.accessor(alice).then((accessor) => accessor.rotate('crm', apiKey('k3'))),
    ]);

    const kept = await keptKey(first);
    expect(['k2', 'k3']).toContain(kept);
    expect(await keyOf(await first.accessor(alice), 'crm')).toBe(kept);
    expect(await keyOf(await last.accessor(alice), 'crm')).toBe(kept);
  });

  it('connects a credential once when one connect link is submitted twice at once', async () => {
    const { servers } = await instances(count);
    const link = await connectLinkOf(servers[0], 'crm', alice);
    if (!link || 'signInRequired' in link) throw new Error('expected a connect link');

    gates.verify = gate();

    const first = servers[0].connect.complete(link, 'crm_first');
    await gates.verify.arrived;
    const second = await servers[count - 1].connect.complete(link, 'crm_second');
    gates.verify.open();

    expect({ first: await first, second }).toEqual({
      first: { ok: false, message: expect.stringContaining('already used'), reason: 'used' },
      second: { ok: true },
    });
    expect(await keptKey(servers[0])).toBe('crm_second');
  });

  it('refreshes once for N concurrent refreshes of a credential whose refresh token rotates', async () => {
    const { servers } = await instances(count);
    await (
      await servers[0].accessor(alice)
    ).set('github', { type: 'oauth', accessToken: 'at-0', tokenType: 'Bearer', scopes: [], refreshToken: 'rt-0' });

    const refreshed = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => (await servers[index % count].accessor(alice)).refresh('github')),
    );

    expect(idp.calls).toBe(1);
    expect(idp.seen).toEqual(['rt-0']);
    expect(refreshed.map((resolved) => (resolved?.credential as OAuth | undefined)?.accessToken)).toEqual(
      Array(8).fill('at-1'),
    );
    expect(await keptKey(servers[0], 'github')).toBe('rt-1');
  });
});

/** A credential source that keeps what it is given, and holds its first write at `setGate` when one is set. */
function sourceKeeping(setGate?: Gate): { source: CredentialSource; kept: Map<string, string> } {
  const kept = new Map<string, string>();
  return {
    kept,
    source: {
      get: async () => null,
      set: async (request, credential) => {
        await setGate?.pass();
        kept.set(request.provider, credential.type === 'api_key' ? credential.key : '');
      },
      delete: async (request) => {
        kept.delete(request.provider);
      },
    },
  };
}

describe.each([1, 2] as const)('vault races with a credential source on %s instance(s) sharing a store', (count) => {
  async function serversWith(source: CredentialSource): Promise<ServerInstance[]> {
    const storage = await memoryStore();
    return Array.from({ length: count }, () => serverOn(storage, [crm, github], source));
  }

  /**
   * Start `contender` while the first change is held, and wait until it is held behind that change: queued on the same
   * instance, or refused the change lock on the other; a contender that nothing holds back has finished by then.
   */
  async function contendWith(
    servers: ServerInstance[],
    contender: () => Promise<void>,
  ): Promise<{ running: Promise<void> }> {
    const held = count === 1 ? Promise.resolve() : waitingForChangeLock(servers[1]);
    const running = contender();
    await Promise.race([held, running]);
    return { running };
  }

  it('keeps the source and the vault on the same one of two concurrent rotations', async () => {
    const setGate = gate();
    const { source, kept } = sourceKeeping(setGate);
    const servers = await serversWith(source);

    const first = (await servers[0].accessor(alice)).rotate('crm', apiKey('k2'));
    await setGate.arrived;
    const { running: second } = await contendWith(servers, async () =>
      (await servers[count - 1].accessor(alice)).rotate('crm', apiKey('k3')),
    );
    setGate.open();
    await Promise.all([first, second]);

    expect({ vault: await keptKey(servers[0]), source: kept.get('crm') ?? null }).toEqual({
      vault: 'k3',
      source: 'k3',
    });
  });

  it('keeps the source and the vault agreeing after a revoke and a set at once', async () => {
    const { source, kept } = sourceKeeping();
    const servers = await serversWith(source);
    kept.set('crm', 'k1');
    await servers[0].vault.storeCredential('principal:alice', 'crm', apiKey('k1'), 'user', 'alice');
    const revokeGate = gate();
    const revokeInVault = servers[0].vault.revokeCredential.bind(servers[0].vault);
    jest.spyOn(servers[0].vault, 'revokeCredential').mockImplementation(async (...args) => {
      await revokeGate.pass();
      return revokeInVault(...args);
    });

    const first = (await servers[0].accessor(alice)).revoke('crm');
    await revokeGate.arrived;
    const { running: second } = await contendWith(servers, async () =>
      (await servers[count - 1].accessor(alice)).set('crm', apiKey('k2')),
    );
    revokeGate.open();
    await Promise.all([first, second]);

    expect({ vault: await keptKey(servers[0]), source: kept.get('crm') ?? null }).toEqual({
      vault: 'k2',
      source: 'k2',
    });
  });
});
