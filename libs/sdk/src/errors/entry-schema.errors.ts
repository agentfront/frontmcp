import { InternalMcpError } from './mcp.error';

/** An entry's schema FrontMCP cannot use: not a schema it takes, or one with no JSON Schema to list. Stops startup. */
export class EntrySchemaError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'ENTRY_SCHEMA_INVALID');
  }
}
