/**
 * A skill's id names one skill: it is neither another skill's id nor another skill's `<skill-path>`.
 *
 * `frontmcp/skills/search`, `frontmcp/skills/load` and the Skilled OpenAPI meta-tools name a skill by its id (#629), and `skill://`
 * names it by its path. When two skills have one id, or an id is another skill's path, one name means two skills, so
 * the registry refuses that state, for skills declared at startup and for `registerSkillContent`.
 */
import 'reflect-metadata';

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createProviderRegistryWithScope } from '../../__test-utils__/fixtures/scope.fixtures';
import {
  skill,
  Skill,
  SkillContext,
  type ScopeEntry,
  type SkillContent,
  type SkillMetadata,
  type SkillType,
} from '../../common';
import { InvalidSkillError, PublicMcpError } from '../../errors';
import { MemorySkillProvider } from '../providers/memory-skill.provider';
import { findSkillByPath } from '../sep-2640/sep-2640.resource-helpers';
import { skillDir } from '../skill-directory-loader';
import SkillRegistry from '../skill.registry';

const owner = () => ({ kind: 'app' as const, id: 'collision-app', ref: Symbol('collision') });

const content = (id: string, name: string, overrides: Partial<SkillContent> = {}): SkillContent => ({
  id,
  name,
  description: `${name} skill`,
  instructions: `# ${name}`,
  tools: [],
  ...overrides,
});

async function emptyRegistry(): Promise<SkillRegistry> {
  const registry = new SkillRegistry(await createProviderRegistryWithScope(), [], owner());
  await registry.ready;
  // Builds the storage provider an empty registry otherwise creates on its first skill, so a test can hold it back
  await (registry as unknown as { storage(): Promise<unknown> }).storage();
  return registry;
}

function scopeOf(registry: SkillRegistry): ScopeEntry {
  return { skills: registry, logger: { warn: jest.fn() } } as unknown as ScopeEntry;
}

interface TestProvider {
  add: (skill: SkillContent) => Promise<void>;
  count: (options?: { tags?: string[]; includeHidden?: boolean }) => Promise<number>;
  remove: (id: string) => Promise<void>;
  list: (options?: { offset?: number; limit?: number }) => Promise<{
    skills: { id?: string; name: string }[];
    total: number;
    hasMore: boolean;
  }>;
}

/** The registry's storage provider, whose `remove` or `list` a test can hold back, fail or cap. */
function providerOf(registry: SkillRegistry): TestProvider {
  return (registry as unknown as { storageProvider: TestProvider }).storageProvider;
}

/** Holds the provider's removals back until `release()`; `started` resolves once one begins. */
function holdRemovals(registry: SkillRegistry): { started: Promise<void>; release: () => void } {
  const provider = providerOf(registry);
  const remove = provider.remove.bind(provider);
  let release: () => void = () => undefined;
  let begin: () => void = () => undefined;
  const started = new Promise<void>((resolve) => (begin = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  provider.remove = async (id) => {
    begin();
    await released;
    return remove(id);
  };
  return { started, release: () => release() };
}

/** Let the adopting registry's asynchronous provider updates settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function skillIds(registry: SkillRegistry): Promise<Record<string, string[]>> {
  const ids = (list: { id?: string; name: string }[]) => list.map((m) => m.id ?? m.name).sort();
  return {
    search: ids((await registry.search('skill')).map((r) => r.metadata)),
    list: ids((await registry.listSkills()).skills),
    count: [String(await registry.count())],
  };
}

describe('SkillRegistry: an id that another skill has as its id or its path', () => {
  describe('registerSkillContent', () => {
    it("refuses a skill whose id is another skill's path", async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('reports-v1', 'target'));

      await expect(registry.registerSkillContent(content('target', 'other'))).rejects.toThrow(PublicMcpError);
      await expect(registry.registerSkillContent(content('target', 'other'))).rejects.toThrow(
        /id "target" of skill "other" is the skill:\/\/ path of skill "target"/,
      );

      // Nothing changed: the URI still names the one skill it did.
      expect(registry.getSkills().map((s) => s.metadata.id)).toEqual(['reports-v1']);
      expect(findSkillByPath(scopeOf(registry), 'target')?.metadata.id).toBe('reports-v1');
    });

    it("refuses a skill whose path is another skill's id", async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('target', 'other'));

      await expect(registry.registerSkillContent(content('reports-v1', 'target'))).rejects.toThrow(
        /id "target" of skill "other" is the skill:\/\/ path of skill "target"/,
      );

      expect(findSkillByPath(scopeOf(registry), 'other')?.metadata.id).toBe('target');
      expect((await registry.loadSkill('target'))?.skill.name).toBe('other');
    });

    it('refuses a dynamic skill with the id of a skill declared at startup, or of a sibling registry', async () => {
      @Skill({ name: 'declared', description: 'Declared at startup', instructions: '# declared' })
      class DeclaredSkill extends SkillContext {}
      const parent = new SkillRegistry(await createProviderRegistryWithScope(), [DeclaredSkill], owner());
      const [child, sibling] = [await emptyRegistry(), await emptyRegistry()];
      await parent.ready;
      await parent.adoptFromChild(child, child.owner);
      await parent.adoptFromChild(sibling, sibling.owner);
      await sibling.registerSkillContent(content('weekly', 'weekly'));

      await expect(child.registerSkillContent(content('declared', 'declared'))).rejects.toThrow(
        /id "declared" names two skills/,
      );
      await expect(child.registerSkillContent(content('weekly', 'weekly'))).rejects.toThrow(
        /id "weekly" names two skills/,
      );
      expect((await parent.loadSkill('declared'))?.skill.instructions).toBe('# declared');
    });

    it('refuses a dynamic skill whose id is the path of a skill declared at startup', async () => {
      @Skill({ name: 'target', description: 'Declared at startup', instructions: '# target' })
      class TargetSkill extends SkillContext {}

      const registry = new SkillRegistry(await createProviderRegistryWithScope(), [TargetSkill], owner());
      await registry.ready;

      // Accepted, `skill://target/SKILL.md` would resolve to TargetSkill while `loadSkill('target')`
      // returned the dynamic skill's body, judged by TargetSkill's gates.
      await expect(registry.registerSkillContent(content('target', 'other'))).rejects.toThrow(PublicMcpError);

      expect((await registry.loadSkill('target'))?.skill.description).toBe('Declared at startup');
    });

    it('keeps a refused replacement from dropping the version it would have replaced', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('invoices', 'invoices', { description: 'first' }));
      await registry.registerSkillContent(content('ledger', 'ledger'));

      await expect(
        registry.registerSkillContent(content('invoices', 'billing', { description: 'second' })),
      ).resolves.toMatchObject({ id: 'invoices' });
      await expect(registry.registerSkillContent(content('ledger', 'invoices'))).rejects.toThrow(PublicMcpError);

      expect((await registry.loadSkill('ledger'))?.skill.name).toBe('ledger');
    });

    it('accepts what a bundle sync registers: an id that is its own path, re-registration, renames', async () => {
      const registry = await emptyRegistry();

      // First sync.
      await registry.registerSkillContent(content('invoices', 'invoices'));
      await registry.registerSkillContent(content('reports', 'reports'));
      // The next sync re-registers the same ids, one renamed, and adds one whose id is its path.
      await registry.registerSkillContent(content('invoices', 'invoices', { description: 'v2' }));
      await registry.registerSkillContent(content('reports', 'quarterly-reports'));
      await registry.registerSkillContent(content('refunds', 'refunds'));

      expect(
        registry
          .getSkills()
          .map((s) => s.metadata.id)
          .sort(),
      ).toEqual(['invoices', 'refunds', 'reports']);
      expect(findSkillByPath(scopeOf(registry), 'quarterly-reports')?.metadata.id).toBe('reports');
    });

    it("keeps an unregistered skill's earlier handle from removing its next registration", async () => {
      const registry = await emptyRegistry();
      const earlier = await registry.registerSkillContent(content('reports', 'reports'));
      await registry.unregisterSkill('reports');
      await registry.registerSkillContent(content('reports', 'reports', { description: 'again' }));

      await earlier.unregister();

      expect(registry.getSkills().map((s) => s.metadata.id)).toEqual(['reports']);
    });

    it("accepts a new skill at a path that a removed skill's id left free", async () => {
      const registry = await emptyRegistry();
      const old = await registry.registerSkillContent(content('target', 'other'));
      await old.unregister();

      await expect(registry.registerSkillContent(content('reports-v1', 'target'))).resolves.toMatchObject({
        id: 'reports-v1',
      });
    });
  });

  describe('registerSkillContent across calls and registries', () => {
    it('refuses one of two concurrent registrations that would collide', async () => {
      const registry = await emptyRegistry();

      const results = await Promise.allSettled([
        registry.registerSkillContent(content('reports-v1', 'target')),
        registry.registerSkillContent(content('target', 'other')),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(registry.getSkills()).toHaveLength(1);
    });

    it("refuses a child registry's skill whose id is a path in the registry that adopts it", async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      await parent.registerSkillContent(content('reports-v1', 'target'));

      await expect(child.registerSkillContent(content('target', 'other'))).rejects.toThrow(
        /id "target" of skill "other" is the skill:\/\/ path of skill "target"/,
      );
      expect(child.getSkills()).toHaveLength(0);
      expect(findSkillByPath(scopeOf(parent), 'target')?.metadata.id).toBe('reports-v1');
    });

    it("refuses a child registry's skill that collides with a sibling registry's", async () => {
      const parent = await emptyRegistry();
      const first = await emptyRegistry();
      const second = await emptyRegistry();
      await parent.adoptFromChild(first, owner());
      await parent.adoptFromChild(second, owner());
      await first.registerSkillContent(content('reports-v1', 'target'));

      await expect(second.registerSkillContent(content('target', 'other'))).rejects.toThrow(PublicMcpError);
      expect(second.getSkills()).toHaveLength(0);
    });

    it("drops a child's removed skills from the registry that adopts it", async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      await child.registerSkillContent(content('reports-v1', 'target'));
      await child.registerSkillContent(content('ledger', 'ledger'));
      await child.registerSkillContent(content('invoices', 'invoices'));
      await settle();
      expect((await skillIds(parent)).list).toEqual(['invoices', 'ledger', 'reports-v1']);

      // One removed by a superseding registration, one unregistered.
      await child.registerSkillContent(content('target', 'other'), { supersedes: ['reports-v1'] });
      await child.unregisterSkill('ledger');

      for (const phase of ['at once', 'once the provider caught up']) {
        if (phase !== 'at once') await settle();
        await expect(parent.loadSkill('reports-v1')).resolves.toBeUndefined();
        await expect(parent.loadSkill('ledger')).resolves.toBeUndefined();
        const ids = await skillIds(parent);
        expect(ids.list).not.toContain('reports-v1');
        expect(ids.list).not.toContain('ledger');
        expect(ids.search).not.toContain('reports-v1');
        expect(ids.search).not.toContain('ledger');
      }
      expect(await skillIds(parent)).toEqual({
        search: ['invoices', 'target'],
        list: ['invoices', 'target'],
        count: ['2'],
      });
    });

    it('refuses one of two concurrent registrations in sibling registries that would collide', async () => {
      const parent = await emptyRegistry();
      const first = await emptyRegistry();
      const second = await emptyRegistry();
      await parent.adoptFromChild(first, owner());
      await parent.adoptFromChild(second, owner());

      const results = await Promise.allSettled([
        first.registerSkillContent(content('reports-v1', 'target')),
        second.registerSkillContent(content('target', 'other')),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(parent.getSkills()).toHaveLength(1);
    });
  });

  // A bundle sync registers every skill of the new bundle, then unregisters the ones it drops, and
  // names in `supersedes` the previous bundle's skills it has not registered again yet.
  describe('registerSkillContent with supersedes', () => {
    it('accepts a new skill whose id is the path of a skill the same change drops, removing that skill', async () => {
      const registry = await emptyRegistry();
      const previous = await registry.registerSkillContent(content('reports-v1', 'target'));

      const handle = await registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports-v1'] });

      // Removed in the same commit, so `skill://target/SKILL.md` and `loadSkill('target')` never
      // name different skills, even before the caller's own removal runs.
      expect(handle.removed).toEqual(['reports-v1']);
      expect(findSkillByPath(scopeOf(registry), 'other')?.metadata.id).toBe('target');
      expect(registry.getSkills().map((s) => s.metadata.id)).toEqual(['target']);
      await expect(previous.unregister()).resolves.toBeUndefined();
      expect(registry.getSkills().map((s) => s.metadata.id)).toEqual(['target']);
    });

    it('accepts a change that renames a kept skill off the path a new id takes', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('reports', 'target'));

      const first = await registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports'] });
      expect(first.removed).toEqual(['reports']);
      await registry.registerSkillContent(content('reports', 'quarterly'));

      expect(findSkillByPath(scopeOf(registry), 'quarterly')?.metadata.id).toBe('reports');
      expect(findSkillByPath(scopeOf(registry), 'other')?.metadata.id).toBe('target');
    });

    it("keeps a removed skill's earlier handle from removing its next registration", async () => {
      const registry = await emptyRegistry();
      const earlier = await registry.registerSkillContent(content('reports', 'target'));
      await registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports'] });
      await registry.registerSkillContent(content('reports', 'quarterly'));

      await earlier.unregister();

      expect(findSkillByPath(scopeOf(registry), 'quarterly')?.metadata.id).toBe('reports');
    });

    it('does not serve a removed skill while its removal from the storage provider is pending', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('reports-v1', 'target'));
      let release: () => void = () => undefined;
      let removing: () => void = () => undefined;
      const removeStarted = new Promise<void>((resolve) => (removing = resolve));
      const provider = providerOf(registry);
      const remove = provider.remove.bind(provider);
      provider.remove = async (id) => {
        removing();
        await new Promise<void>((resolve) => (release = resolve));
        return remove(id);
      };

      const registering = registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports-v1'] });
      await removeStarted;

      await expect(registry.loadSkill('reports-v1')).resolves.toBeUndefined();
      expect((await skillIds(registry)).search).not.toContain('reports-v1');
      release();
      await registering;
      await expect(registry.loadSkill('reports-v1')).resolves.toBeUndefined();
    });

    it('does not serve a removed skill that the storage provider failed to remove', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('reports-v1', 'target'));
      await registry.registerSkillContent(content('ledger', 'ledger'));
      providerOf(registry).remove = async () => {
        throw new Error('provider unavailable');
      };

      const handle = await registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports-v1'] });

      expect(handle.removed).toEqual(['reports-v1']);
      await expect(registry.loadSkill('reports-v1')).resolves.toBeUndefined();
      expect(await skillIds(registry)).toEqual({
        search: ['ledger', 'target'],
        list: ['ledger', 'target'],
        count: ['2'],
      });

      // Registered again, it is served again.
      await registry.registerSkillContent(content('reports-v1', 'reports'));
      await expect(registry.loadSkill('reports-v1')).resolves.toMatchObject({ skill: { id: 'reports-v1' } });
      expect((await skillIds(registry)).list).toEqual(['ledger', 'reports-v1', 'target']);
    });

    it('keeps a superseded skill that does not collide with the new one', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('invoices', 'invoices'));

      const handle = await registry.registerSkillContent(content('refunds', 'refunds'), { supersedes: ['invoices'] });

      expect(handle.removed).toEqual([]);
      expect(
        registry
          .getSkills()
          .map((s) => s.metadata.id)
          .sort(),
      ).toEqual(['invoices', 'refunds']);
    });

    it('refuses the registration that brings a superseded skill back to the colliding path', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('reports', 'target'));
      await registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports'] });

      await expect(registry.registerSkillContent(content('reports', 'target'))).rejects.toThrow(PublicMcpError);
    });

    it('still refuses a collision with a skill the change does not supersede', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('reports-v1', 'target'));
      await registry.registerSkillContent(content('ledger', 'ledger'));

      await expect(
        registry.registerSkillContent(content('target', 'other'), { supersedes: ['ledger'] }),
      ).rejects.toThrow(/id "target" of skill "other" is the skill:\/\/ path of skill "target"/);
    });

    it('cannot supersede a skill declared at startup', async () => {
      @Skill({ id: 'target-skill', name: 'target', description: 'Declared', instructions: '# target' })
      class TargetSkill extends SkillContext {}

      const registry = new SkillRegistry(await createProviderRegistryWithScope(), [TargetSkill], owner());
      await registry.ready;

      await expect(
        registry.registerSkillContent(content('target', 'other'), { supersedes: ['target-skill'] }),
      ).rejects.toThrow(PublicMcpError);
    });
  });

  describe('the storage provider and adopting registries', () => {
    it('stops the adopting registry serving a superseded skill while the removal is pending', async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      await child.registerSkillContent(content('reports-v1', 'target'));
      await settle();
      const held = holdRemovals(child);

      const registering = child.registerSkillContent(content('target', 'other'), { supersedes: ['reports-v1'] });
      await held.started;

      await expect(parent.loadSkill('reports-v1')).resolves.toBeUndefined();
      expect(findSkillByPath(scopeOf(parent), 'other')?.metadata.id).toBe('target');
      held.release();
      await registering;
    });

    it("keeps a skill a child registers again while the adopter's removal of it is pending", async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      await child.registerSkillContent(content('ledger', 'ledger'));
      await settle();
      const held = holdRemovals(parent);

      await child.unregisterSkill('ledger');
      await held.started;
      await child.registerSkillContent(content('ledger', 'ledger', { description: 'ledger skill again' }));
      await settle();
      held.release();
      await settle();

      expect((await skillIds(parent)).list).toEqual(['ledger']);
      expect((await skillIds(parent)).count).toEqual(['1']);
    });

    it("does not bring back a child's removed skill when the adopter's first write of it lands late", async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await child.registerSkillContent(content('ledger', 'ledger'));
      await child.registerSkillContent(content('invoices', 'invoices'));
      const provider = providerOf(parent);
      const add = provider.add.bind(provider);
      let release: () => void = () => undefined;
      let begin: () => void = () => undefined;
      const started = new Promise<void>((resolve) => (begin = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      provider.add = async (skill) => {
        begin();
        await released;
        return add(skill);
      };

      const adopting = parent.adoptFromChild(child, owner());
      await started;
      await child.unregisterSkill('ledger');
      await settle();
      release();
      await adopting;
      await settle();

      await expect(parent.loadSkill('ledger')).resolves.toBeUndefined();
      expect(await skillIds(parent)).toEqual({ search: ['invoices'], list: ['invoices'], count: ['1'] });
    });

    it("does not serve a child's skill removed before the adopter's storage provider has loaded", async () => {
      const parent = new SkillRegistry(await createProviderRegistryWithScope(), [], owner());
      await parent.ready;
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      const initialize = MemorySkillProvider.prototype.initialize;
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      const heldLoad = jest.spyOn(MemorySkillProvider.prototype, 'initialize').mockImplementationOnce(async function (
        this: MemorySkillProvider,
      ) {
        await released;
        return initialize.call(this);
      });

      try {
        await child.registerSkillContent(content('ledger', 'ledger'));
        await child.registerSkillContent(content('invoices', 'invoices'));
        await child.unregisterSkill('ledger');
        await settle();
        expect(heldLoad).toHaveBeenCalledTimes(1);
        release();
        await settle();

        await expect(parent.loadSkill('ledger')).resolves.toBeUndefined();
        expect(await skillIds(parent)).toEqual({ search: ['invoices'], list: ['invoices'], count: ['1'] });
      } finally {
        heldLoad.mockRestore();
      }
    });

    it('keeps the storage provider in step when a change subscriber throws', async () => {
      const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const registry = await emptyRegistry();
      registry.subscribe({}, () => {
        throw new Error('subscriber failed');
      });
      const providerIds = async () => (await providerOf(registry).list()).skills.map((m) => m.id ?? m.name);

      await registry.registerSkillContent(content('ledger', 'ledger'));
      expect(await providerIds()).toEqual(['ledger']);
      await registry.unregisterSkill('ledger');
      expect(await providerIds()).toEqual([]);
      error.mockRestore();
    });

    it('does not bring back a skill a subscriber removes while its registration is being announced', async () => {
      const registry = await emptyRegistry();
      let removing = true;
      registry.subscribe({}, () => {
        if (!removing) return;
        removing = false;
        void registry.unregisterSkill('ledger');
      });

      await registry.registerSkillContent(content('ledger', 'ledger'));
      await settle();

      expect(registry.getSkills()).toHaveLength(0);
      expect(await skillIds(registry)).toEqual({ search: [], list: [], count: ['0'] });
    });

    it("does not bring back a child's skill that a subscriber of the adopter removes while the change is announced", async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      let removing = false;
      parent.subscribe({}, () => {
        if (!removing) return;
        removing = false;
        void child.unregisterSkill('ledger');
      });

      removing = true;
      await child.registerSkillContent(content('ledger', 'ledger'));
      await settle();

      expect(await skillIds(parent)).toEqual({ search: [], list: [], count: ['0'] });
    });

    it("shows a child's skill registered again even when the adopter failed to remove its old copy", async () => {
      const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      await child.registerSkillContent(content('ledger', 'ledger'));
      await settle();
      providerOf(parent).remove = async () => {
        throw new Error('provider unavailable');
      };

      await child.unregisterSkill('ledger');
      await child.registerSkillContent(content('ledger', 'ledger', { description: 'ledger skill again' }));
      await settle();

      expect(await skillIds(parent)).toEqual({ search: ['ledger'], list: ['ledger'], count: ['1'] });
      error.mockRestore();
    });

    it('skips a skill withdrawn while the provider answers a list or a count', async () => {
      const parent = await emptyRegistry();
      const child = await emptyRegistry();
      await parent.adoptFromChild(child, owner());
      await child.registerSkillContent(content('ledger', 'ledger'));
      await child.registerSkillContent(content('invoices', 'invoices'));
      await settle();
      // The child removes a skill while the parent's provider is answering (after it read its rows).
      const provider = providerOf(parent);
      const list = provider.list.bind(provider);
      const count = provider.count.bind(provider);
      let pending: string | undefined;
      const removeDuringRead = () => {
        if (pending) void child.unregisterSkill(pending);
        pending = undefined;
      };
      provider.list = async (options) => {
        const page = await list(options);
        removeDuringRead();
        return page;
      };
      provider.count = async (options) => {
        const counted = await count(options);
        removeDuringRead();
        return counted;
      };

      pending = 'ledger';
      expect((await parent.listSkills()).skills.map((m) => m.id ?? m.name)).toEqual(['invoices']);
      pending = 'invoices';
      await expect(parent.count()).resolves.toBe(0);
    });

    it('counts what it lists when a removal completes between reading the count and the list', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('ledger', 'ledger'));
      await registry.registerSkillContent(content('reports', 'reports'));
      const held = holdRemovals(registry);
      const unregistering = registry.unregisterSkill('reports');
      await held.started;
      // The removal completes right after the provider's first read (its count, or its list).
      const provider = providerOf(registry);
      const count = provider.count.bind(provider);
      const list = provider.list.bind(provider);
      let firstRead = true;
      const afterRead = async <T>(value: T): Promise<T> => {
        if (firstRead) {
          firstRead = false;
          held.release();
          await settle();
        }
        return value;
      };
      provider.count = async (options) => afterRead(await count(options));
      provider.list = async (options) => afterRead(await list(options));

      await expect(registry.count()).resolves.toBe(1);
      await unregistering;
      await expect(registry.count()).resolves.toBe((await registry.listSkills()).total);
    });

    it('does not count a withdrawn skill that a paging provider lists on a later page', async () => {
      const registry = await emptyRegistry();
      await registry.registerSkillContent(content('ledger', 'ledger'));
      await registry.registerSkillContent(content('reports-v1', 'target'));
      const provider = providerOf(registry);
      provider.remove = async () => {
        throw new Error('provider unavailable');
      };
      // A provider that returns one skill per page and reports the rest with `hasMore`.
      const list = provider.list.bind(provider);
      provider.list = async (options) => {
        const page = await list({ ...options, limit: Number.MAX_SAFE_INTEGER, offset: 0 });
        const offset = options?.offset ?? 0;
        return { skills: page.skills.slice(offset, offset + 1), total: page.total, hasMore: offset + 1 < page.total };
      };

      await registry.registerSkillContent(content('target', 'other'), { supersedes: ['reports-v1'] });

      await expect(registry.count()).resolves.toBe(2);
    });
  });

  describe('skills declared at startup', () => {
    it("fail to start when one skill's id is another's path", async () => {
      @Skill({ name: 'target', description: 'Addressed by its name', instructions: '# target' })
      class NamedSkill extends SkillContext {}

      @Skill({ id: 'target', name: 'other', description: 'Addressed by its id', instructions: '# other' })
      class AliasedSkill extends SkillContext {}

      const registry = new SkillRegistry(await createProviderRegistryWithScope(), [NamedSkill, AliasedSkill], owner());

      await expect(registry.ready).rejects.toThrow(InvalidSkillError);
      await expect(registry.ready).rejects.toThrow(
        /id "target" of skill "other" is the skill:\/\/ path of skill "target"/,
      );
    });

    describe('with one name', () => {
      const runbookAt = (folder: string, metadata: Pick<SkillMetadata, 'id' | 'authorities'> = {}) => {
        @Skill({
          name: 'runbook',
          description: `The runbook of ${folder}`,
          instructions: `# ${folder}`,
          skillPath: [folder, 'runbook'],
          ...metadata,
        })
        class RunbookSkill extends SkillContext {}
        return RunbookSkill;
      };
      const registryOf = async (...skills: SkillType[]) =>
        new SkillRegistry(await createProviderRegistryWithScope(), skills, owner());

      it('fail to start when neither has an id, or both have the same one', async () => {
        const named = await registryOf(runbookAt('ops'), runbookAt('help'));
        await expect(named.ready).rejects.toThrow(InvalidSkillError);
        await expect(named.ready).rejects.toThrow(
          'id "runbook" names two skills, "runbook" (skill://ops/runbook of app "collision-app") and ' +
            '"runbook" (skill://help/runbook of app "collision-app")',
        );
        const withIds = await registryOf(runbookAt('ops', { id: 'steps' }), runbookAt('help', { id: 'steps' }));
        await expect(withIds.ready).rejects.toThrow('id "steps" names two skills');
      });

      it('start when one of them has an id of its own, and each is loaded by its id', async () => {
        const registry = await registryOf(runbookAt('ops', { id: 'ops-runbook' }), runbookAt('help'));
        await registry.ready;

        expect((await registry.loadSkill('ops-runbook'))?.skill.instructions).toBe('# ops');
        expect((await registry.loadSkill('runbook'))?.skill.instructions).toBe('# help');
        expect((await registry.search('runbook')).map((found) => found.metadata.description).sort()).toEqual([
          'The runbook of help',
          'The runbook of ops',
        ]);
      });

      const startInTwoApps = async (first: SkillType, second: SkillType) => {
        const [registry, sibling] = [await registryOf(first), await registryOf(second)];
        await Promise.all([registry.ready, sibling.ready]);
        await registry.adoptFromChild(sibling, sibling.owner);
        registry.assertNoCollision();
      };

      it('start when they are one skill, registered by two apps', async () => {
        const shared = runbookAt('ops', { authorities: { guards: [() => true] } });
        await expect(startInTwoApps(shared, shared)).resolves.toBeUndefined();
      });

      it('start when two apps load one folder', async () => {
        const folder = join(await mkdtemp(join(tmpdir(), 'skills-')), 'runbook');
        try {
          await mkdir(folder);
          await writeFile(join(folder, 'SKILL.md'), '---\nname: runbook\ndescription: The runbook\n---\n\n# ops\n');

          await expect(startInTwoApps(await skillDir(folder), await skillDir(folder))).resolves.toBeUndefined();
        } finally {
          await rm(dirname(folder), { recursive: true, force: true });
        }
      });

      it('fail to start when two apps register one skill() result with different metadata', async () => {
        const runbook = skill({
          name: 'runbook',
          description: 'The runbook',
          instructions: '# ops',
          authorities: { guards: [() => true] },
        });
        const changed = (metadata: Partial<SkillMetadata>) =>
          startInTwoApps(runbook, { ...runbook, metadata: { ...runbook.metadata, ...metadata } });

        await expect(changed({ tools: ['page_on_call'] })).resolves.toBeUndefined();
        await expect(changed({ instructions: '# help' })).rejects.toThrow('id "runbook" names two skills');
        await expect(changed({ authorities: { guards: [() => false] } })).rejects.toThrow(
          'id "runbook" names two skills',
        );
      });
    });

    it('start when every id is its own path or no other skill path', async () => {
      @Skill({ name: 'target', description: 'Addressed by its name', instructions: '# target' })
      class NamedSkill extends SkillContext {}

      @Skill({ id: 'other-id', name: 'other', description: 'Addressed by its id', instructions: '# other' })
      class AliasedSkill extends SkillContext {}

      @Skill({ id: 'plain', name: 'plain', description: 'Id equals name', instructions: '# plain' })
      class PlainSkill extends SkillContext {}

      const registry = new SkillRegistry(
        await createProviderRegistryWithScope(),
        [NamedSkill, AliasedSkill, PlainSkill],
        owner(),
      );

      await expect(registry.ready).resolves.toBeUndefined();
      expect(registry.getSkills()).toHaveLength(3);
    });
  });
});
