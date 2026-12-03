/**
 * A SEP-2640 entry is built from the bytes its caller reads, and a skill over the SEP's per-skill limits is reported.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, writeFile } from '@frontmcp/utils';

import type { EntryOwnerRef, ScopeEntry, SkillAction, SkillContent } from '../../../common';
import { ProviderNotRegisteredError } from '../../../errors';
import type ProviderRegistry from '../../../provider/provider.registry';
import { isShapedPerCaller } from '../../../transport/mcp-20260728/result-decorator';
import type { SkillCatalogSource } from '../../skill-catalog-source';
import { loadSkillDirectory } from '../../skill-directory-loader';
import { createSkillInstance, type SkillInstance } from '../../skill.instance';
import { SKILL_LIMITS } from '../sep-2640.serving';
import { buildRegisteredSkillEntry } from '../sep-2640.skill-entry';

const owner: EntryOwnerRef = { kind: 'app', id: 'app', ref: Symbol('app') };

function scopeWith(source?: SkillCatalogSource) {
  const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() };
  const providers = {
    get: () => {
      if (!source) throw new ProviderNotRegisteredError('SkillCatalogSource');
      return source;
    },
    getActiveScope: () => ({ logger }),
  };
  return { logger, providers, scope: { logger, providers } as unknown as ScopeEntry };
}

async function directorySkill(files: number): Promise<{ instance: SkillInstance; content: SkillContent }> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'skill-entry-')), 'big-skill');
  await mkdir(joinPath(dir, 'assets'), { recursive: true });
  await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: big-skill\ndescription: Many files\n---\n\nBody.');
  for (let index = 0; index < files; index++) await writeFile(joinPath(dir, 'assets', `file-${index}.txt`), 'x');
  const { logger } = scopeWith();
  const instance = createSkillInstance(
    await loadSkillDirectory(dir),
    { getActiveScope: () => ({ logger }) } as unknown as ProviderRegistry,
    owner,
  );
  return { instance, content: await instance.load() };
}

const action = (actionId: string): SkillAction => ({
  actionId,
  summary: `${actionId} summary`,
  inputJsonSchema: { type: 'object' },
  outputJsonSchema: { type: 'object' },
});

describe('buildRegisteredSkillEntry', () => {
  it(`warns once about a skill over ${SKILL_LIMITS.files} files`, async () => {
    const { instance, content } = await directorySkill(SKILL_LIMITS.files);
    const { scope, logger } = scopeWith();

    const entry = await buildRegisteredSkillEntry(scope, instance, content, {});
    await buildRegisteredSkillEntry(scope, instance, content, {});

    expect(entry.resources).toHaveLength(SKILL_LIMITS.files + 1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('skill://big-skill/SKILL.md serves 513 files');
  });

  it('does not warn about a skill within the limits', async () => {
    const { instance, content } = await directorySkill(2);
    const { scope, logger } = scopeWith();

    await buildRegisteredSkillEntry(scope, instance, content, {});

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("digests the SKILL.md each caller reads, with the actions a plugin's skill source lists for that caller", async () => {
    const { instance, content } = await directorySkill(0);
    const withActions = { ...content, actions: [action('getOrder'), action('voidOrder')] };
    const visibleTo = async (_skill: SkillContent, authInfo: unknown) =>
      (authInfo as { admin?: boolean }).admin ? [action('getOrder'), action('voidOrder')] : [action('getOrder')];
    const { scope } = scopeWith({ ready: async () => undefined, actions: { hint: 'Run one.', visibleTo } });

    const asViewer = await buildRegisteredSkillEntry(scope, instance, withActions, { admin: false });
    const asAdmin = await buildRegisteredSkillEntry(scope, instance, withActions, { admin: true });

    expect(asViewer.resources).not.toEqual(asAdmin.resources);
  });
});

describe('the files of a SEP-2640 entry', () => {
  it('lists a file whose name holds a percent sign, at its encoded URI', async () => {
    const { instance, content } = await directorySkill(0);
    await writeFile(joinPath(instance.getPublishedDir() as string, 'assets', '100%.txt'), '100 percent');
    const { scope } = scopeWith();

    const entry = await buildRegisteredSkillEntry(scope, instance, content, {});

    expect(entry.resources).toEqual(
      expect.arrayContaining([expect.objectContaining({ uri: 'skill://big-skill/assets/100%25.txt', size: 11 })]),
    );
  });

  it('keeps the files of the content they were read from, when the skill reloads while its SKILL.md renders', async () => {
    const base = { id: 'notes', name: 'notes', description: 'Notes', instructions: 'Take notes.', tools: [] };
    const reference = (name: string) => ({ name, description: name, filename: `${name}.md`, content: `# ${name}` });
    const before: SkillContent = { ...base, resolvedReferences: [reference('before')] };
    const after: SkillContent = { ...base, resolvedReferences: [reference('after')] };
    let current = before;
    const skill = {
      metadata: { id: 'notes', name: 'notes' },
      getSkillPathSegments: () => ['notes'],
      getSkillPath: () => 'notes',
      getBaseDir: () => undefined,
      getPublishedDir: () => undefined,
      getResources: () => undefined,
      load: async () => current,
    } as unknown as SkillInstance;
    // The skill reloads while its SKILL.md is being rendered
    const visibleTo = async () => {
      current = after;
      return [];
    };
    const { scope } = scopeWith({ ready: async () => undefined, actions: { hint: 'Run one.', visibleTo } });

    const entry = await buildRegisteredSkillEntry(scope, skill, { ...before, actions: [action('getNote')] }, {});

    expect(entry.resources).toEqual([
      expect.objectContaining({ uri: 'skill://notes/SKILL.md' }),
      expect.objectContaining({ uri: 'skill://notes/references/after.md' }),
    ]);
  });
});

describe('isShapedPerCaller for the skills results', () => {
  function scopeFor(source?: SkillCatalogSource) {
    const { scope } = scopeWith(source);
    return {
      ...scope,
      metadata: {},
      hooks: { getFlowHooks: () => [] },
    } as unknown as Parameters<typeof isShapedPerCaller>[0];
  }

  it.each(['skills/list', 'skills/get'])('%s is shared when nothing renders a SKILL.md per caller', (method) => {
    expect(isShapedPerCaller(scopeFor(), method)).toBe(false);
  });

  it.each(['skills/list', 'skills/get', 'resources/read'])(
    "%s is per caller when a plugin's skill source lists actions per caller",
    (method) => {
      const source = { ready: async () => undefined, actions: { hint: 'Run one.', visibleTo: async () => [] } };

      expect(isShapedPerCaller(scopeFor(source), method)).toBe(true);
    },
  );
});
