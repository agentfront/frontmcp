/**
 * Tool-scoped memory stored by 1.x, under the tool's `owner:name` name and encrypted for it, keeps being read by the
 * tool after the upgrade to 2.0, where its name is `owner.name`. New values are written under the 2.0 name, and the
 * 1.x entry is dropped once the key is written, or before it is forgotten. The fallback goes in 3.0.
 */
import type { FrontMcpContext, RunningTool } from '@frontmcp/sdk';

import { legacyToolNameOf, RememberAccessor } from '../providers/remember-accessor.provider';
import type { RememberStoreInterface } from '../providers/remember-store.interface';
import { encryptAndSerialize, getKeySourceForScope } from '../remember.crypto';
import type { RememberPluginOptions } from '../remember.types';

let runningTool: RunningTool | undefined;

jest.mock('@frontmcp/sdk', () => ({
  ...jest.requireActual('@frontmcp/sdk'),
  getRunningTool: () => runningTool,
}));

const SESSION = 'session-1';
const CUSTOM_KEY = 'legacy-tool-name-test-key';
const TOOL = { name: 'notes', fullName: 'notebook.notes' };
const LEGACY_PREFIX = `remember:v2:tool:${encodeURIComponent('notebook:notes')}:${SESSION}:`;
const NEW_PREFIX = `remember:v2:tool:notebook.notes:${SESSION}:`;

class MapStore implements RememberStoreInterface {
  readonly data = new Map<string, string>();
  async setValue(key: string, value: unknown): Promise<void> {
    this.data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  async getValue<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async exists(key: string): Promise<boolean> {
    return this.data.has(key);
  }
  async keys(pattern = '*'): Promise<string[]> {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\\*/g, '\u0000');
    const regex = new RegExp('^' + escaped.replace(/\*/g, '.*').replace(/\u0000/g, '\\*') + '$');
    return [...this.data.keys()].filter((key) => regex.test(key));
  }
  async close(): Promise<void> {
    this.data.clear();
  }
}

/** What 1.x wrote for `key`: the entry, encrypted for the tool's `owner:name` name. */
async function legacyValue(value: unknown, toolName = 'notebook:notes'): Promise<string> {
  const now = Date.now();
  return encryptAndSerialize(
    { value, createdAt: now, updatedAt: now },
    getKeySourceForScope('tool', { sessionId: SESSION, toolName }, CUSTOM_KEY),
  );
}

describe('RememberAccessor 1.x tool names', () => {
  let store: MapStore;
  let accessor: RememberAccessor;
  const config: RememberPluginOptions = {
    type: 'memory',
    encryption: { enabled: true, customKey: CUSTOM_KEY, earlierValues: 'rewrite' },
    skipLegacyPurge: true,
  };

  beforeEach(() => {
    store = new MapStore();
    const ctx = { sessionId: SESSION, authInfo: { sessionId: SESSION } } as unknown as FrontMcpContext;
    accessor = new RememberAccessor(store, ctx, config);
    runningTool = TOOL;
  });

  afterEach(() => {
    runningTool = undefined;
  });

  it("gives the 1.x name, split where the running tool's name starts", () => {
    expect(legacyToolNameOf({ name: 'notes', fullName: 'notebook.notes' })).toBe('notebook:notes');
    expect(legacyToolNameOf({ name: 'notes', fullName: 'acme.api.notes' })).toBe('acme.api:notes');
    expect(legacyToolNameOf({ name: 'get.status', fullName: 'status.get.status' })).toBe('status:get.status');
    expect(legacyToolNameOf({ name: 'esm.echo', fullName: 'billing.esm.echo', namespace: 'esm' })).toBe(
      'billing:esm:echo',
    );
    expect(legacyToolNameOf({ name: 'notes', fullName: 'notes' })).toBeUndefined();
    expect(legacyToolNameOf(undefined)).toBeUndefined();
  });

  it('reads, lists and forgets the 1.x value of a tool whose app id has a "."', async () => {
    runningTool = { name: 'notes', fullName: 'acme.api.notes' };
    const legacyPrefix = `remember:v2:tool:${encodeURIComponent('acme.api:notes')}:${SESSION}:`;
    store.data.set(`${legacyPrefix}note`, await legacyValue('from 1.x', 'acme.api:notes'));

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('from 1.x');
    await expect(accessor.list({ scope: 'tool' })).resolves.toEqual(['note']);
    await accessor.forget('note', { scope: 'tool' });
    expect(store.data.size).toBe(0);
  });

  it('reads, updates and forgets the 1.x value of a package tool, whose namespace 1.x joined with ":"', async () => {
    runningTool = { name: 'esm.echo', fullName: 'billing.esm.echo', namespace: 'esm' };
    const legacyPrefix = `remember:v2:tool:${encodeURIComponent('billing:esm:echo')}:${SESSION}:`;
    store.data.set(`${legacyPrefix}note`, await legacyValue('from 1.x', 'billing:esm:echo'));

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('from 1.x');
    await expect(accessor.list({ scope: 'tool' })).resolves.toEqual(['note']);
    await expect(accessor.update('note', 'updated', { scope: 'tool' })).resolves.toBe(true);
    expect(store.data.has(`${legacyPrefix}note`)).toBe(false);
    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('updated');

    store.data.set(`${legacyPrefix}other`, await legacyValue('older', 'billing:esm:echo'));
    await accessor.forget('other', { scope: 'tool' });
    expect(store.data.has(`${legacyPrefix}other`)).toBe(false);
  });

  it('leaves no readable 1.x value when forget fails on the 2.0 key', async () => {
    await accessor.set('note', 'from 2.0', { scope: 'tool' });
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));
    const original = store.delete.bind(store);
    jest.spyOn(store, 'delete').mockImplementation(async (key: string) => {
      if (key.startsWith(NEW_PREFIX)) throw new Error('store unavailable');
      return original(key);
    });

    await expect(accessor.forget('note', { scope: 'tool' })).rejects.toThrow('store unavailable');
    jest.restoreAllMocks();

    expect(store.data.has(`${LEGACY_PREFIX}note`)).toBe(false);
    await expect(accessor.get('note', { scope: 'tool' })).resolves.not.toBe('from 1.x');
  });

  it.each(['set', 'update'] as const)('keeps the 1.x value when %s fails on the 2.0 key', async (operation) => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));
    const original = store.setValue.bind(store);
    jest.spyOn(store, 'setValue').mockImplementation(async (key: string, value: unknown) => {
      if (key.startsWith(NEW_PREFIX)) throw new Error('store unavailable');
      return original(key, value);
    });

    const mutation =
      operation === 'set'
        ? accessor.set('note', 'from 2.0', { scope: 'tool' })
        : accessor.update('note', 'updated', { scope: 'tool' });
    await expect(mutation).rejects.toThrow('store unavailable');
    jest.restoreAllMocks();

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('from 1.x');
    await expect(accessor.update('note', 'retried', { scope: 'tool' })).resolves.toBe(true);
    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('retried');
    expect(store.data.has(`${LEGACY_PREFIX}note`)).toBe(false);
  });

  it('reads a value 1.x stored under the owner:name key, decrypted with its 1.x context', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('from 1.x');
    await expect(accessor.knows('note', { scope: 'tool' })).resolves.toBe(true);
    await expect(accessor.getEntry('note', { scope: 'tool' })).resolves.toMatchObject({ value: 'from 1.x' });
    await expect(accessor.list({ scope: 'tool' })).resolves.toEqual(['note']);
  });

  it('does not decrypt a 1.x value encrypted for another tool', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('other tool', 'notebook:other'));

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBeUndefined();
  });

  it('prefers the 2.0 value, and lists a key once', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));
    await accessor.set('note', 'from 2.0', { scope: 'tool' });

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('from 2.0');
    await expect(accessor.list({ scope: 'tool' })).resolves.toEqual(['note']);
  });

  it('writes under the 2.0 name only, and drops the 1.x entry', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));

    await accessor.set('note', 'from 2.0', { scope: 'tool' });

    expect([...store.data.keys()]).toEqual([`${NEW_PREFIX}note`]);
  });

  it('updates a 1.x value into the 2.0 key', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));

    await expect(accessor.update('note', 'updated', { scope: 'tool' })).resolves.toBe(true);

    expect([...store.data.keys()]).toEqual([`${NEW_PREFIX}note`]);
    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBe('updated');
  });

  it('forgets the 1.x value too', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));

    await accessor.forget('note', { scope: 'tool' });

    expect(store.data.size).toBe(0);
    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBeUndefined();
  });

  it('reads no 1.x value for a tool name without an owner', async () => {
    runningTool = { name: 'notes', fullName: 'notes' };
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));

    await expect(accessor.get('note', { scope: 'tool' })).resolves.toBeUndefined();
  });

  it('leaves the session scope alone', async () => {
    store.data.set(`${LEGACY_PREFIX}note`, await legacyValue('from 1.x'));

    await expect(accessor.get('note', { scope: 'session' })).resolves.toBeUndefined();
  });
});
