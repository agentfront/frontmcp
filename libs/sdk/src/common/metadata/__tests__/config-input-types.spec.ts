/**
 * A config written by hand compiles with only the pagination fields it sets: `pagination: { tools: { mode: 'auto' } }`
 * leaves `pageSize` and `autoThreshold` to their defaults, in `@FrontMcp()` as in the factories, while the parsed config
 * and `FrontMcpMetadata` keep `pageSize` a `number`. A route's handler is still called with a plain `ServerRequest`.
 * The fixture imports from the package's entry point and is compiled under strict.
 */
import { resolve } from 'node:path';

import * as ts from 'typescript';

function strictCompileErrors(fileName: string): string[] {
  const configFile = resolve(__dirname, '../../../../tsconfig.spec.json');
  const parsed = ts.getParsedCommandLineOfConfigFile(configFile, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
  if (!parsed) throw new Error(`${configFile} could not be read`);
  const program = ts.createProgram([fileName], {
    ...parsed.options,
    strict: true,
    noEmit: true,
    composite: false,
    declaration: false,
    rootDir: undefined,
  });
  const sourceFile = program.getSourceFile(fileName);
  return [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)].map(
    (diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  );
}

it('compiles a partial pagination input, keeps the parsed fields required, and calls a route handler as before', () => {
  expect(strictCompileErrors(resolve(__dirname, 'fixtures/config-input-types.fixture.ts'))).toEqual([]);
}, 60_000);
