/**
 * SEP-2640 SkillRegistry conformance tests.
 *
 * Verifies that the registry declares the SEP-2640 extension capability
 * when skills are present, and that instruction URIs round-trip cleanly.
 */

import 'reflect-metadata';

import { createProviderRegistryWithScope } from '../../../__test-utils__/fixtures/scope.fixtures';
import { skill } from '../../../common/decorators/skill.decorator';
import SkillRegistry from '../../skill.registry';
import { SEP_2640_EXTENSION_ID } from '../sep-2640.constants';

describe('SkillRegistry — SEP-2640 conformance', () => {
  const owner = { kind: 'app' as const, id: 'test-app', ref: Symbol('test') };

  it('declares no extensions when empty', async () => {
    const providers = await createProviderRegistryWithScope();
    const registry = new SkillRegistry(providers, [], owner);
    await registry.ready;

    const caps = registry.getCapabilities();
    expect(caps).toEqual({});
  });

  it('declares SEP-2640 extension, with directoryRead, under `extensions` alone when skills exist', async () => {
    const providers = await createProviderRegistryWithScope();
    const aSkill = skill({
      name: 'demo',
      description: 'Demo',
      instructions: 'Do a thing',
    });
    const registry = new SkillRegistry(providers, [aSkill], owner);
    await registry.ready;

    expect(registry.getCapabilities()).toEqual({ extensions: { [SEP_2640_EXTENSION_ID]: { directoryRead: true } } });
  });

  it('records instruction URIs without duplicates', async () => {
    const providers = await createProviderRegistryWithScope();
    const aSkill = skill({ name: 'a', description: 'A', instructions: 'x' });
    const registry = new SkillRegistry(providers, [aSkill], owner);
    await registry.ready;

    registry.addSep2640InstructionUri('skill://a/SKILL.md');
    registry.addSep2640InstructionUri('skill://a/SKILL.md'); // duplicate ignored
    registry.addSep2640InstructionUri('skill://b/SKILL.md');

    expect(registry.getSep2640InstructionUris()).toEqual(['skill://a/SKILL.md', 'skill://b/SKILL.md']);
  });
});
