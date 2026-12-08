/**
 * In 2.0 `AuthProvidersAccessor` requires the lifecycle methods, and `AuthProvidersLifecycleAccessor` is its alias
 * (BC2-009): an object written against the 1.15.0 interface no longer compiles. Each source is compiled on its own,
 * as an app's build would compile it.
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

const LIFECYCLE_METHODS =
  'set: async () => undefined, rotate: async () => undefined, revoke: async () => undefined, revokeAll: async () => []';

describe('AuthProvidersAccessor in 2.0 (BC2-009)', () => {
  it('requires set, rotate, revoke and revokeAll of an object written against 1.15.0', () => {
    const diagnostics = diagnosticsOf(`export const accessor: AuthProvidersAccessor = ${ACCESSOR_OF_1_15_0};`);

    expect(diagnostics.join('\n')).toMatch(/set, rotate, revoke, (and 1 more|revokeAll)/);
  });

  it('compiles with the four methods added', () => {
    expect(
      diagnosticsOf(
        `export const accessor: AuthProvidersAccessor = { ...${ACCESSOR_OF_1_15_0}, ${LIFECYCLE_METHODS} };`,
      ),
    ).toEqual([]);
  });

  it('still requires its own members', () => {
    expect(
      diagnosticsOf(
        `export const accessor: AuthProvidersAccessor = { ...${ACCESSOR_OF_1_15_0}, ${LIFECYCLE_METHODS}, get: undefined };`,
      ),
    ).not.toEqual([]);
  });

  it('keeps AuthProvidersLifecycleAccessor as an alias, assignable both ways', () => {
    const source =
      `export const lifecycle: AuthProvidersLifecycleAccessor = { ...${ACCESSOR_OF_1_15_0}, ${LIFECYCLE_METHODS} };\n` +
      'export const accessor: AuthProvidersAccessor = lifecycle;\n' +
      'export const back: AuthProvidersLifecycleAccessor = accessor;';

    expect(diagnosticsOf(source)).toEqual([]);
  });
});
