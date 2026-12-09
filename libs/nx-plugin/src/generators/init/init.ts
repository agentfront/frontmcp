import {
  formatFiles,
  readNxJson,
  updateNxJson,
  type GeneratorCallback,
  type TargetConfiguration,
  type TargetDefaultValue,
  type Tree,
} from '@nx/devkit';

import { addFrontmcpDependencies } from '../../utils/add-dependencies.js';
import { getFrontmcpDependencies, getFrontmcpDevDependencies, getJestDevDependencies } from '../../utils/versions.js';
import type { InitGeneratorSchema } from './schema.js';

const BUILD_EXECUTORS = ['@frontmcp/nx:build', '@frontmcp/nx:build-exec'] as const;
const TEST_EXECUTOR = '@frontmcp/nx:test';

/**
 * Puts `base` under a `targetDefaults` value, so what the workspace already set wins. Since Nx 24
 * a value can also be an ordered array of filtered entries, merged in order with later entries
 * winning: `base` goes first there as an entry without a filter, merged into the first entry when
 * that one has no filter either, so running the generator again changes nothing.
 */
function withBaseline(value: TargetDefaultValue | undefined, base: Partial<TargetConfiguration>): TargetDefaultValue {
  if (!Array.isArray(value)) return { ...base, ...value };
  const [first, ...rest] = value;
  if (first && !first.filter) return [{ ...base, ...first }, ...rest];
  return [base, ...value];
}

/**
 * Executors are only cached when the target (or a `targetDefaults` entry for
 * the executor) says so — Nx does not read that from the plugin itself.
 */
function makeExecutorsCacheable(tree: Tree): void {
  const nxJson = readNxJson(tree);
  if (!nxJson) return;

  const targetDefaults = nxJson.targetDefaults ?? {};
  const inputs = nxJson.namedInputs?.['production'] ? ['production', '^production'] : undefined;

  for (const executor of BUILD_EXECUTORS) {
    targetDefaults[executor] = withBaseline(targetDefaults[executor], {
      cache: true,
      dependsOn: ['^build'],
      ...(inputs && { inputs }),
    });
  }
  // Default inputs, as in the workspace generator's nx.json: `production` leaves out the spec files
  targetDefaults[TEST_EXECUTOR] = withBaseline(targetDefaults[TEST_EXECUTOR], { cache: true });

  updateNxJson(tree, { ...nxJson, targetDefaults });
}

export async function initGenerator(tree: Tree, schema: InitGeneratorSchema = {}): Promise<GeneratorCallback> {
  makeExecutorsCacheable(tree);

  const installTask = schema.skipPackageJson
    ? () => undefined
    : addFrontmcpDependencies(
        tree,
        { ...getFrontmcpDependencies(), tslib: '^2.3.0' },
        { ...getFrontmcpDevDependencies(), ...getJestDevDependencies() },
        { keepExistingVersions: true },
      );

  if (!schema.skipFormat) {
    await formatFiles(tree);
  }

  return installTask;
}

export default initGenerator;
