/**
 * `AuthProvidersAccessor` keeps its 1.15.0 members: an object written against 1.15.0 (a test double, an accessor of an
 * app's own) still compiles. The lifecycle methods are on `AuthProvidersLifecycleAccessor`, which joins it in 2.0
 * (BC2-009). Each source is compiled on its own, as an app's build would compile it.
 */
import * as path from 'node:path';

import * as ts from 'typescript';

const ACCESSOR_MODULE = path.resolve(__dirname, '../auth-providers.accessor');
const APP_FILE = path.resolve(__dirname, 'accessor-of-an-app.ts');

const ACCESSOR_OF_1_15_0 = `{
  get: async () => null,
  getMany: async () => new Map(),
  headers: async () => ({}),
  headersMany: async () => ({}),
  refresh: async () => null,
  has: async () => false,
  isRegistered: () => false,
  invalidate: () => undefined,
  invalidateAll: () => undefined,
  listProviders: () => [],
  listAvailable: async () => [],
}`;

function diagnosticsOf(source: string): string[] {
  const appSource = `import type { AuthProvidersAccessor, AuthProvidersLifecycleAccessor } from ${JSON.stringify(ACCESSOR_MODULE)};\n${source}`;
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [] };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (fileName) => fileName === APP_FILE || ts.sys.fileExists(fileName);
  host.readFile = (fileName) => (fileName === APP_FILE ? appSource : readFile(fileName));
  host.getSourceFile = (fileName, languageVersion) =>
    fileName === APP_FILE
      ? ts.createSourceFile(fileName, appSource, languageVersion)
      : getSourceFile(fileName, languageVersion);
  const program = ts.createProgram([APP_FILE], options, host);
  return ts
    .getPreEmitDiagnostics(program, program.getSourceFile(APP_FILE))
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
}

describe('AuthProvidersAccessor of 1.15.0', () => {
  it('compiles as an object literal without the lifecycle methods', () => {
    expect(diagnosticsOf(`export const accessor: AuthProvidersAccessor = ${ACCESSOR_OF_1_15_0};`)).toEqual([]);
  });

  it('still requires its own members', () => {
    expect(
      diagnosticsOf(`export const accessor: AuthProvidersAccessor = { ...${ACCESSOR_OF_1_15_0}, get: undefined };`),
    ).not.toEqual([]);
  });

  it('is extended by AuthProvidersLifecycleAccessor, which requires set, rotate, revoke and revokeAll', () => {
    const lifecycle = `{ ...${ACCESSOR_OF_1_15_0}, set: async () => undefined, rotate: async () => undefined, revoke: async () => undefined, revokeAll: async () => [] }`;

    expect(diagnosticsOf(`export const accessor: AuthProvidersLifecycleAccessor = ${lifecycle};`)).toEqual([]);
    expect(diagnosticsOf(`export const accessor: AuthProvidersLifecycleAccessor = ${ACCESSOR_OF_1_15_0};`)).not.toEqual(
      [],
    );
  });
});
