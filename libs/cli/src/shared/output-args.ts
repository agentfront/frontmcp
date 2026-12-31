import * as path from 'path';

type TypeScript = typeof import('typescript');
type ProjectConfig = import('typescript').ParsedCommandLine;

/** The project's own TypeScript, or `undefined` when it cannot be loaded from `cwd`. */
export function loadProjectTypeScript(cwd: string): TypeScript | undefined {
  try {
    return require(require.resolve('typescript', { paths: [cwd] })) as TypeScript;
  } catch {
    return undefined;
  }
}

/**
 * What a `tsc --project` call with `--outDir` needs beside its own `args` to write the compiled files of any project.
 *
 * A tsconfig.json made for a type check or for a bundler can turn the output off with `noEmit` or
 * `emitDeclarationOnly`. A call without `--outDir` only checks types and gets no arguments.
 */
export function outputArgs(args: string[], cwd: string): string[] {
  if (!args.includes('--project') || !args.includes('--outDir')) return [];
  const emitArgs = ['--noEmit', 'false', '--emitDeclarationOnly', 'false'];
  const ts = loadProjectTypeScript(cwd);
  const config = ts?.createProgram && readProjectConfig(ts, args, cwd);
  if (!ts || !config) return emitArgs;
  return [
    ...emitArgs,
    ...buildInfoArgs(config, args, cwd),
    ...importExtensionArgs(ts, config),
    ...sourceRootArgs(ts, config),
  ];
}

/**
 * Keeps a build apart from the `.tsbuildinfo` of an earlier one, for which `tsc` writes no unchanged file again.
 * A `composite` project cannot go without the file, so it lies in the output folder, which a build clears first.
 */
function buildInfoArgs(config: ProjectConfig, args: string[], cwd: string): string[] {
  const { composite, incremental, tsBuildInfoFile } = config.options;
  if (composite) {
    const outDir = path.resolve(cwd, args[args.indexOf('--outDir') + 1]);
    return ['--tsBuildInfoFile', path.join(outDir, 'tsconfig.tsbuildinfo')];
  }
  return incremental || tsBuildInfoFile ? ['--incremental', 'false', '--tsBuildInfoFile', 'null'] : [];
}

/**
 * TypeScript allows imports of `./file.ts` in compiled files only when it may rewrite them to `./file.js` (TS5096).
 * Before 5.7 it cannot, and its own error names the option.
 */
function importExtensionArgs(ts: TypeScript, config: ProjectConfig): string[] {
  if (!config.options.allowImportingTsExtensions) return [];
  const rewrite = ['--rewriteRelativeImportExtensions'];
  return ts.parseCommandLine(rewrite).errors.length === 0 ? rewrite : [];
}

/**
 * The `--rootDir` that keeps the output layout of TypeScript 5 for a `tsc --project` call.
 *
 * Without `rootDir`, TypeScript 5 mirrors the common folder of the sources it emits under `outDir`. TypeScript 6
 * takes the folder of tsconfig.json and refuses to build when the two differ (TS5011). Returns no arguments when
 * the project or the call sets `rootDir`, for a `composite` project, whose root is the folder of tsconfig.json in
 * both versions, and when the project's TypeScript is older than 6.
 */
function sourceRootArgs(ts: TypeScript, config: ProjectConfig): string[] {
  if (Number.parseInt(ts.versionMajorMinor, 10) < 6 || config.options.rootDir || config.options.composite) return [];

  const host = ts.createCompilerHost(config.options);
  const readSourceFile = host.getSourceFile;
  // What a package imports is never emitted, so its declarations are not worth parsing.
  host.getSourceFile = (fileName, languageVersion, ...rest) =>
    isPackageDeclaration(fileName)
      ? ts.createSourceFile(fileName, '', languageVersion)
      : readSourceFile(fileName, languageVersion, ...rest);
  const program = ts.createProgram({
    rootNames: config.fileNames,
    options: config.options,
    projectReferences: config.projectReferences,
    host,
  });
  const emittedSources = program
    .getSourceFiles()
    .filter((file) => !file.isDeclarationFile && !program.isSourceFileFromExternalLibrary(file))
    .map((file) => file.fileName);
  const rootDir = commonFolder(emittedSources);
  return rootDir ? ['--rootDir', rootDir] : [];
}

/** The project's configuration with `extends` and `args` applied, as `tsc` reads it. */
function readProjectConfig(ts: TypeScript, args: string[], cwd: string): ProjectConfig | undefined {
  const { options } = ts.parseCommandLine(args);
  return ts.getParsedCommandLineOfConfigFile(path.resolve(cwd, options.project ?? ''), options, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
}

function isPackageDeclaration(fileName: string): boolean {
  return fileName.includes('/node_modules/') && /\.d\.[cm]?ts$/.test(fileName);
}

/** The deepest folder that holds all `files`; `undefined` for no files and for files on different drives. */
function commonFolder(files: string[]): string | undefined {
  const folders = files.map((file) => path.dirname(path.resolve(file)).split(path.sep));
  if (folders.length === 0) return undefined;
  const common = folders.reduce((shared, folder) => {
    const end = shared.findIndex((name, index) => name !== folder[index]);
    return end === -1 ? shared : shared.slice(0, end);
  });
  return common.length === 0 ? undefined : path.resolve(common.join(path.sep) + path.sep);
}
