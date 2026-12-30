import { AjvJsonSchemaValidator, McpServer, type Implementation, type McpServerOptions } from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

// The MCP server builds Ajv to check the elicitation results it requests itself, which FrontMCP never does; build it on first use.
export function createMcpServer(info: Implementation, options: McpServerOptions): McpServer {
  let validator: AjvJsonSchemaValidator | undefined;
  const server = new McpServer(info, {
    ...options,
    jsonSchemaValidator: {
      getValidator: (schema) => (validator ??= new AjvJsonSchemaValidator()).getValidator(schema),
    },
  });
  // It counts its questions from a number of its own, so a late answer to another connection of the session finds none here
  questionCountOf(server)._requestMessageId = Number.parseInt(randomUUID().slice(0, 7), 16);
  return server;
}

/** The count from which the MCP SDK numbers the questions of a server. */
export function questionCountOf(server: McpServer): { _requestMessageId: number } {
  return server as unknown as { _requestMessageId: number };
}
