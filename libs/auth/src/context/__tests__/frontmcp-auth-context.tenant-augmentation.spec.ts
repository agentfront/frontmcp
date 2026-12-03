/**
 * An app that already declares its own `tenant` on the auth context (an `authorities.pipes` field) still compiles:
 * FrontMCP's tenant (#1630) is `this.auth.user.tenantId`, which no augmentation of `ExtendFrontMcpAuthContext` reaches.
 * The app is compiled on its own, as its build would compile it.
 */
import * as path from 'node:path';

import * as ts from 'typescript';

const CONTEXT_MODULE = path.resolve(__dirname, '../frontmcp-auth-context');
const APP_FILE = path.resolve(__dirname, 'tenant-augmenting-app.ts');

const APP_SOURCE = `
import type { FrontMcpAuthContext } from ${JSON.stringify(CONTEXT_MODULE)};

declare global {
  interface ExtendFrontMcpAuthContext {
    tenant: string;
  }
}

export function tenantsOf(auth: FrontMcpAuthContext): [string, string | undefined] {
  return [auth.tenant, auth.user.tenantId];
}
`;

function diagnosticsOf(fileNames: string[]): string[] {
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [] };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (fileName) => fileName === APP_FILE || ts.sys.fileExists(fileName);
  host.readFile = (fileName) => (fileName === APP_FILE ? APP_SOURCE : readFile(fileName));
  host.getSourceFile = (fileName, languageVersion) =>
    fileName === APP_FILE
      ? ts.createSourceFile(fileName, APP_SOURCE, languageVersion)
      : getSourceFile(fileName, languageVersion);
  const program = ts.createProgram([APP_FILE], options, host);
  return fileNames.flatMap((fileName) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(fileName))
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
  );
}

describe('ExtendFrontMcpAuthContext with its own tenant', () => {
  it('compiles: neither the app nor the auth context reports an error', () => {
    expect(diagnosticsOf([APP_FILE, `${CONTEXT_MODULE}.ts`])).toEqual([]);
  });
});
