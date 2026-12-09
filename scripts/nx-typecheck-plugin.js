// @ts-check
/**
 * Infers a `typecheck` target that runs `tsc --build tsconfig.json --emitDeclarationOnly` in each project, as
 * `@nx/js/typescript` did up to Nx 22. The project's tsconfig.json references its lib and spec configs, so this
 * checks the spec files too.
 *
 * Since Nx 24, `@nx/js/typescript` infers no `typecheck` target outside a TS solution setup when the project's
 * build is one it assumes type-checks (`@nx/js:tsc`, `@nx/esbuild:esbuild`, a webpack config, ...). Those builds
 * check the library sources only, so the spec files of most projects would go unchecked. This plugin comes after
 * `@nx/js/typescript` in nx.json, so its target replaces the inferred one where both exist.
 *
 * A project is skipped when its tsconfig.json sets `nx.addTypecheckTarget: false`, or when it or a config it
 * references sets `noEmit: true`, which `tsc --build` refuses; `@nx/js/typescript` checks those with `tsc --noEmit`.
 */
const { existsSync } = require('node:fs');
const { basename, dirname, join, relative, resolve } = require('node:path');

const ts = require('typescript');

const TARGET_NAME = 'typecheck';
const DECLARATIONS = '**/*.{d.ts,d.cts,d.mts}';

/** @param {string} file */
function readConfig(file) {
  const { config, error } = ts.readConfigFile(file, ts.sys.readFile);
  if (error) return undefined;
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(file), undefined, file);
  return { raw: config, options: parsed.options, references: parsed.projectReferences ?? [] };
}

/**
 * @param {string} workspaceRoot
 * @param {string} projectRoot workspace-relative
 * @param {string} absolute
 */
function token(workspaceRoot, projectRoot, absolute) {
  const fromProject = relative(join(workspaceRoot, projectRoot), absolute);
  if (!fromProject.startsWith('..')) return fromProject ? `{projectRoot}/${fromProject}` : '{projectRoot}';
  return `{workspaceRoot}/${relative(workspaceRoot, absolute)}`;
}

/**
 * The target for one project, or undefined when the project gets none.
 * @param {string} configFile workspace-relative path of the project's tsconfig.json
 * @param {string} workspaceRoot
 */
function typecheckTarget(configFile, workspaceRoot) {
  const projectRoot = dirname(configFile);
  const absoluteRoot = join(workspaceRoot, projectRoot);
  if (projectRoot === '.') return undefined;
  if (!existsSync(join(absoluteRoot, 'project.json')) && !existsSync(join(absoluteRoot, 'package.json'))) {
    return undefined;
  }

  const root = readConfig(join(workspaceRoot, configFile));
  if (!root || root.raw?.nx?.addTypecheckTarget === false || root.options.noEmit) return undefined;

  const outputs = [`{projectRoot}/tsconfig.tsbuildinfo`];
  for (const reference of root.references) {
    const referenceFile =
      existsSync(reference.path) && !reference.path.endsWith('.json')
        ? join(reference.path, 'tsconfig.json')
        : reference.path;
    const referenced = readConfig(resolve(referenceFile));
    if (!referenced) continue;
    if (referenced.options.noEmit) return undefined;
    const outDir = referenced.options.outDir;
    if (outDir) {
      const dir = token(workspaceRoot, projectRoot, outDir);
      outputs.push(`${dir}/${DECLARATIONS}`);
      if (referenced.options.declarationMap) outputs.push(`${dir}/${DECLARATIONS}.map`);
      const buildInfo =
        referenced.options.tsBuildInfoFile ?? join(outDir, `${basename(referenceFile, '.json')}.tsbuildinfo`);
      outputs.push(token(workspaceRoot, projectRoot, resolve(dirname(referenceFile), buildInfo)));
    } else {
      outputs.push(`${token(workspaceRoot, projectRoot, dirname(resolve(referenceFile)))}/${DECLARATIONS}`);
    }
  }

  return {
    executor: 'nx:run-commands',
    options: { cwd: projectRoot, command: 'tsc --build tsconfig.json --emitDeclarationOnly' },
    dependsOn: [`^${TARGET_NAME}`, '^build'],
    cache: true,
    inputs: [
      'default',
      '^production',
      '{workspaceRoot}/tsconfig.base.json',
      { externalDependencies: ['typescript'] },
      { dependentTasksOutputFiles: '**/*.{d.ts,d.cts,d.mts,tsbuildinfo}', transitive: true },
    ],
    outputs: [...new Set(outputs)],
    metadata: {
      technologies: ['typescript'],
      description: 'Runs type-checking for the project, spec files included.',
    },
  };
}

/** @type {import('@nx/devkit').CreateNodes} */
const createNodes = [
  '**/tsconfig.json',
  async (configFiles, _options, context) =>
    configFiles.flatMap((configFile) => {
      const target = typecheckTarget(configFile, context.workspaceRoot);
      if (!target) return [];
      return [[configFile, { projects: { [dirname(configFile)]: { targets: { [TARGET_NAME]: target } } } }]];
    }),
];

module.exports = { createNodes, typecheckTarget };
