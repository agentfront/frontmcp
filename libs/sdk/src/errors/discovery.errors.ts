import { InternalMcpError } from './mcp.error';

/** Two discovered files that register the same tool name, resource URI or prompt name. */
export class DiscoveredEntryConflictError extends InternalMcpError {
  constructor(kind: 'tool' | 'resource' | 'prompt', name: string, firstFile: string, secondFile: string) {
    super(
      `Discovered ${kind} "${name}" is defined twice: in ${firstFile} and in ${secondFile}. Rename one of them, or ` +
        `list the one to keep in @App({ ${kind}s: [...] }), which wins over discovered files.`,
      'DISCOVERED_ENTRY_CONFLICT',
    );
  }
}

/** A discovered file whose default export is not a tool, resource or prompt of its folder. */
export class InvalidDiscoveredEntryError extends InternalMcpError {
  constructor(kind: 'tool' | 'resource' | 'prompt', file: string, reason: string) {
    super(
      `${file} is in the discovered ${kind}s folder, but its default export is not a ${kind}: ${reason}. Export a ` +
        `@${kind[0].toUpperCase()}${kind.slice(1)} class or a ${kind}() function as default, or move the file out.`,
      'INVALID_DISCOVERED_ENTRY',
    );
  }
}
