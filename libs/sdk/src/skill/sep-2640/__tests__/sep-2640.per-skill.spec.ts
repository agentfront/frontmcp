/**
 * Tests for the per-skill concrete Resource registration helper.
 *
 * SEP-2640 §Resource Metadata says each `skill://<skill-path>/SKILL.md`
 * resource SHOULD carry frontmatter-derived `name`/`description` plus
 * annotations. The per-skill registration emits those, per
 * `skillsConfig.resourceAnnotations` — verified here.
 */

import 'reflect-metadata';

import type { FrontMcpLogger, ResourceFunctionRecord, ScopeEntry, SkillEntry } from '../../../common';
import { ResourceKind } from '../../../common/records/resource.record';
import type ResourceRegistry from '../../../resource/resource.registry';
import { SKILL_MD_MIME_TYPE, SKILL_MD_PRIORITY } from '../sep-2640.constants';
import { buildPerSkillResourceRecord, registerPerSkillResources } from '../sep-2640.per-skill';

function makeSkill(overrides: Partial<SkillEntry> & { name: string; description: string }): SkillEntry {
  return {
    name: overrides.name,
    metadata: {
      name: overrides.name,
      description: overrides.description,
      ...(overrides as { metadata?: object }).metadata,
    },
    getSkillPathSegments: () => [overrides.name],
    getSkillPath: () => overrides.name,
    getDescription(this: SkillEntry) {
      return this.metadata.description;
    },
    ...(overrides as Partial<SkillEntry>),
  } as unknown as SkillEntry;
}

const fakeScope = {} as ScopeEntry;

describe('buildPerSkillResourceRecord', () => {
  it('emits a FUNCTION record with frontmatter-derived name and description', () => {
    const skill = makeSkill({ name: 'review-pr', description: 'Review a GitHub PR' });
    const rec = buildPerSkillResourceRecord(fakeScope, skill);

    expect(rec.kind).toBe(ResourceKind.FUNCTION);
    expect(rec.metadata.uri).toBe('skill://review-pr/SKILL.md');
    expect(rec.metadata.name).toBe('review-pr');
    expect(rec.metadata.description).toBe('Review a GitHub PR');
    expect(rec.metadata.mimeType).toBe(SKILL_MD_MIME_TYPE);
  });

  it('attaches audience: ["assistant"] and no numeric priority by default', () => {
    const skill = makeSkill({ name: 'a', description: 'A' });
    const rec = buildPerSkillResourceRecord(fakeScope, skill);

    expect(rec.metadata.annotations).toEqual({ audience: ['assistant'] });
  });

  it("attaches priority 0.8 under resourceAnnotations: 'full'", () => {
    const skill = makeSkill({ name: 'a', description: 'A' });
    const rec = buildPerSkillResourceRecord(fakeScope, skill, { resourceAnnotations: 'full' });

    expect(rec.metadata.annotations).toEqual({ audience: ['assistant'], priority: SKILL_MD_PRIORITY });
  });

  it("attaches no annotations under resourceAnnotations: 'off'", () => {
    const skill = makeSkill({ name: 'a', description: 'A' });
    const rec = buildPerSkillResourceRecord(fakeScope, skill, {
      resourceAnnotations: 'off',
      lastModified: '2026-05-05T12:00:00Z',
    });

    expect('annotations' in rec.metadata).toBe(false);
  });

  it.each(['no-priority', 'full'] as const)('includes lastModified when supplied under %s', (resourceAnnotations) => {
    const skill = makeSkill({ name: 'a', description: 'A' });
    const rec = buildPerSkillResourceRecord(fakeScope, skill, {
      resourceAnnotations,
      lastModified: '2026-05-05T12:00:00Z',
    });
    expect(rec.metadata.annotations?.lastModified).toBe('2026-05-05T12:00:00Z');
  });

  it('serves a nested skill at its full path, with no _meta key', () => {
    const skill = makeSkill({ name: 'refunds', description: 'Process refunds' });
    Object.defineProperty(skill, 'getSkillPathSegments', {
      value: () => ['acme', 'billing', 'refunds'],
    });
    Object.defineProperty(skill, 'getSkillPath', { value: () => 'acme/billing/refunds' });

    const rec = buildPerSkillResourceRecord(fakeScope, skill);
    expect(rec.metadata.uri).toBe('skill://acme/billing/refunds/SKILL.md');
    expect(rec.metadata._meta).toBeUndefined();
  });

  it('propagates the skill authorities onto the resource metadata so the resource flow enforces it', () => {
    const skill = makeSkill({
      name: 'admin-skill',
      description: 'Admin-only',
      metadata: { authorities: { roles: { any: ['admin'] } } },
    } as never);
    const rec = buildPerSkillResourceRecord(fakeScope, skill);
    expect((rec.metadata as unknown as Record<string, unknown>)['authorities']).toEqual({
      roles: { any: ['admin'] },
    });
  });

  it('carries metadata a plugin adds to the skill, so the plugin gates the resource like the skill', () => {
    const skill = makeSkill({
      name: 'beta-skill',
      description: 'Behind a flag',
      metadata: { name: 'beta-skill', description: 'Behind a flag', featureFlag: 'beta-skills' },
    } as never);
    const rec = buildPerSkillResourceRecord(fakeScope, skill);

    expect((rec.metadata as unknown as Record<string, unknown>)['featureFlag']).toBe('beta-skills');
  });

  it('copies neither core skill fields nor keys the resource sets itself', () => {
    const skill = makeSkill({
      name: 'core-skill',
      description: 'Core fields only',
      metadata: {
        name: 'core-skill',
        description: 'Core fields only',
        instructions: 'Secret steps',
        tags: ['internal'],
        visibility: 'mcp',
        mimeType: 'text/plain',
        title: 'Overridden',
      },
    } as never);
    const rec = buildPerSkillResourceRecord(fakeScope, skill);
    const metadata = rec.metadata as unknown as Record<string, unknown>;

    expect(metadata['instructions']).toBeUndefined();
    expect(metadata['tags']).toBeUndefined();
    expect(metadata['visibility']).toBeUndefined();
    expect(metadata['title']).toBeUndefined();
    expect(metadata['mimeType']).toBe(SKILL_MD_MIME_TYPE);
  });

  it('does not add an authorities key for a skill without authorities (default preserved)', () => {
    const skill = makeSkill({ name: 'public-skill', description: 'Open' });
    const rec = buildPerSkillResourceRecord(fakeScope, skill);
    expect('authorities' in (rec.metadata as object)).toBe(false);
  });
});

type RegisterOptions = Pick<
  Parameters<typeof registerPerSkillResources>[0],
  'resourceAnnotations' | 'resolveLastModified'
>;

function setup(initial: SkillEntry, options: RegisterOptions = {}) {
  let served: SkillEntry[] = [initial];
  const listeners: Array<() => void> = [];
  const records: ResourceFunctionRecord[] = [];
  const disposers: Array<() => void> = [];
  const scope = {
    onDispose: (callback: () => void) => disposers.push(callback),
    skills: {
      hasAny: () => true,
      getSkills: () => served,
      subscribe: (_options: unknown, listener: () => void) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
    },
  } as unknown as ScopeEntry;
  const unregistered: unknown[] = [];
  const notifyListChanged = jest.fn();
  const resourceRegistry = {
    registerDynamicResource: (record: ResourceFunctionRecord) => records.push(record),
    unregisterResourceInstance: (token: unknown) => unregistered.push(token),
    notifyListChanged,
  } as unknown as ResourceRegistry;
  const logger = { verbose: jest.fn(), warn: jest.fn() } as unknown as FrontMcpLogger;

  return {
    register: () =>
      registerPerSkillResources({ scope, skillRegistry: scope.skills, resourceRegistry, logger, ...options }),
    metadata: () => (records[0]?.metadata ?? {}) as unknown as Record<string, unknown>,
    records,
    unregistered,
    notifyListChanged,
    dispose: () => disposers.forEach((callback) => callback()),
    replaceWith: (skill?: SkillEntry) => {
      served = skill ? [skill] : [];
      for (const listener of [...listeners]) listener();
    },
  };
}

describe('registerPerSkillResources annotations', () => {
  const skill = makeSkill({ name: 'report', description: 'Open report' });
  const lastModified = '2026-05-05T12:00:00Z';

  it('adds lastModified next to the audience by default', async () => {
    const harness = setup(skill, { resolveLastModified: async () => lastModified });
    await harness.register();

    expect(harness.metadata()['annotations']).toEqual({ audience: ['assistant'], lastModified });
  });

  it("brings back priority 0.8 under resourceAnnotations: 'full'", async () => {
    const harness = setup(skill, { resourceAnnotations: 'full', resolveLastModified: async () => lastModified });
    await harness.register();

    expect(harness.metadata()['annotations']).toEqual({
      audience: ['assistant'],
      priority: SKILL_MD_PRIORITY,
      lastModified,
    });
  });

  it("neither annotates nor resolves lastModified under resourceAnnotations: 'off'", async () => {
    const resolveLastModified = jest.fn(async () => lastModified);
    const harness = setup(skill, { resourceAnnotations: 'off', resolveLastModified });
    await harness.register();

    expect('annotations' in harness.metadata()).toBe(false);
    expect(resolveLastModified).not.toHaveBeenCalled();
  });
});

describe('registerPerSkillResources when a skill is replaced at the same path (#606)', () => {
  const plain = makeSkill({ name: 'report', description: 'Open report' });
  const gated = makeSkill({
    name: 'report',
    description: 'Gated report',
    metadata: { name: 'report', description: 'Gated report', featureFlag: 'reports', authorities: 'admin' },
  } as never);

  it('takes the policy metadata of a replacement that adds it', async () => {
    const harness = setup(plain);
    await harness.register();

    harness.replaceWith(gated);

    expect(harness.metadata()).toMatchObject({ featureFlag: 'reports', authorities: 'admin' });
    expect(harness.metadata()['description']).toBe('Gated report');
  });

  it('drops the policy metadata of a skill a replacement no longer carries', async () => {
    const harness = setup(gated);
    await harness.register();

    harness.replaceWith(plain);

    expect('featureFlag' in harness.metadata()).toBe(false);
    expect('authorities' in harness.metadata()).toBe(false);
    expect(harness.metadata()).toMatchObject({ uri: 'skill://report/SKILL.md', description: 'Open report' });
  });

  it('announces a resource list change when a replacement changes the description in place', async () => {
    const harness = setup(plain);
    await harness.register();

    harness.replaceWith(makeSkill({ name: 'report', description: 'Open the weekly report' }));

    expect(harness.records).toHaveLength(1);
    expect(harness.metadata()['description']).toBe('Open the weekly report');
    expect(harness.notifyListChanged).toHaveBeenCalledTimes(1);
  });

  it('announces nothing when the skill registry changes but the served skill does not', async () => {
    const harness = setup(plain);
    await harness.register();

    harness.replaceWith(plain);

    expect(harness.notifyListChanged).not.toHaveBeenCalled();
  });

  it('unregisters the resource while no skill serves the path, and registers a new one when one does', async () => {
    const harness = setup(gated);
    await harness.register();

    harness.replaceWith(undefined);
    expect(harness.unregistered).toEqual([harness.records[0]?.provide]);

    harness.replaceWith(plain);
    expect(harness.records).toHaveLength(2);
    expect(harness.records[1]?.metadata).toMatchObject({ uri: 'skill://report/SKILL.md', description: 'Open report' });
  });

  it('stops following the skill registry once the scope is disposed', async () => {
    const harness = setup(plain);
    await harness.register();

    harness.dispose();
    harness.replaceWith(undefined);

    expect(harness.unregistered).toEqual([]);
  });
});
