/**
 * `DynamicPlugin`'s options type has a default, so a plugin that takes no options extends `DynamicPlugin` without
 * type arguments. The fixture imports from the package's entry point and is compiled under strict.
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

it('compiles a plugin that extends DynamicPlugin without type arguments', () => {
  expect(strictCompileErrors(resolve(__dirname, 'fixtures/dynamic-plugin-default.fixture.ts'))).toEqual([]);
}, 60_000);
