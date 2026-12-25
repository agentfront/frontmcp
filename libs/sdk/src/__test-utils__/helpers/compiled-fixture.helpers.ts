import { transformSync as swcTransform, type Options as SwcOptions } from '@swc/core';
import { transformSync as esbuildTransform } from 'esbuild';
import ts from 'typescript';

type Compile = (source: string) => string;

const typescript =
  (options: ts.CompilerOptions): Compile =>
  (source) =>
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, ...options },
    }).outputText;

const esbuild =
  (experimentalDecorators: boolean): Compile =>
  (source) =>
    esbuildTransform(source, {
      loader: 'ts',
      format: 'cjs',
      target: 'es2022',
      tsconfigRaw: { compilerOptions: { experimentalDecorators } },
    }).code;

const swc =
  (transform: NonNullable<SwcOptions['jsc']>['transform']): Compile =>
  (source) =>
    swcTransform(source, {
      swcrc: false,
      configFile: false,
      module: { type: 'commonjs' },
      jsc: { target: 'es2022', parser: { syntax: 'typescript', decorators: true }, transform },
    }).code;

/** The compilers a plugin or a server is built with, each with the decorators it can emit. `tsx` compiles with esbuild. */
const COMPILERS = {
  'tsc with experimentalDecorators': typescript({ experimentalDecorators: true, emitDecoratorMetadata: true }),
  'esbuild with experimentalDecorators': esbuild(true),
  'swc with legacyDecorator': swc({ legacyDecorator: true, decoratorMetadata: true }),
  tsc: typescript({}),
  esbuild: esbuild(false),
  'swc 2022-03': swc({ decoratorVersion: '2022-03' }),
  'swc 2023-11': swc({ decoratorVersion: '2023-11' }),
} satisfies Record<string, Compile>;

export type FixtureCompiler = keyof typeof COMPILERS;

export const FIXTURE_COMPILERS = Object.keys(COMPILERS) as FixtureCompiler[];

/** The compilers that emit standard (TC39) decorators. */
export const STANDARD_DECORATOR_COMPILERS = FIXTURE_COMPILERS.filter((name) => !name.includes(' with '));

/** Compile the TypeScript `source` of a module and return what it exports. It can import `modules` only. */
export function loadFixture<Exports extends object>(
  compiler: FixtureCompiler,
  source: string,
  modules: Record<string, unknown>,
): Exports {
  const requireModule = (id: string): unknown => {
    if (!Object.hasOwn(modules, id)) throw new Error(`The fixture imports "${id}", which it was not given`);
    return modules[id];
  };
  const module = { exports: {} as Exports };
  new Function('require', 'module', 'exports', COMPILERS[compiler](source))(requireModule, module, module.exports);
  return module.exports;
}
