import { betterSqlite3Dependency } from './better-sqlite3-dependency';
import type { Codemod } from './codemod';
import { directMcpServerScope } from './direct-mcp-server-scope';
import { mockOAuthServerLenient } from './mock-oauth-server-lenient';

/** Every codemod `frontmcp upgrade` can apply; a breaking-change entry names one by its id. */
export const CODEMODS: readonly Codemod[] = [mockOAuthServerLenient, betterSqlite3Dependency, directMcpServerScope];

export function findCodemod(id: string): Codemod | undefined {
  return CODEMODS.find((codemod) => codemod.id === id);
}

export { runCodemod } from './codemod';
export type { Codemod, CodemodNote, CodemodReport, FileStore } from './codemod';
export { loadTypeScript } from './typescript';
