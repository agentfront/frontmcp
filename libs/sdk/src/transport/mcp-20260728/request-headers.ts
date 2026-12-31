/** The HTTP headers of a 2026-07-28 request, which repeat parts of its body (SEP-2243), as a client writes them. */
import { PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import { InternalMcpError } from '../../errors/mcp.error';
import { buildParamHeaders } from './client/header-params';
import { encodeHeaderValue } from './header-codec';

/** The parameter `Mcp-Name` repeats. A request of another method has no `Mcp-Name`. */
const NAME_SOURCE: Readonly<Record<string, 'name' | 'uri' | 'taskId'>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'events/poll': 'name',
  'events/stream': 'name',
  'events/subscribe': 'name',
  'events/unsubscribe': 'name',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
};

const RESERVED_HEADERS = [
  'accept',
  'content-type',
  'mcp-method',
  'mcp-name',
  'mcp-protocol-version',
  'mcp-session-id',
] as const;
const PARAM_HEADER_PREFIX = 'mcp-param-';

/** Refuses configured headers the client writes itself, since a second value would contradict the request. */
export function assertNoReservedHeaders(configured: Readonly<Record<string, string>> | undefined): void {
  for (const name of Object.keys(configured ?? {})) {
    const lowerCase = name.toLowerCase();
    if ((RESERVED_HEADERS as readonly string[]).includes(lowerCase) || lowerCase.startsWith(PARAM_HEADER_PREFIX)) {
      throw new InternalMcpError(
        `The header "${name}" cannot be configured for protocol 2026-07-28: the client writes it for each request`,
        'RESERVED_HEADER',
      );
    }
  }
}

/**
 * The MCP headers of one request: `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` where the method has one, and
 * `Mcp-Param-*` for each argument that `inputSchema`, the one of the tool or the event type, marks with `x-mcp-header`.
 */
export function buildMcpRequestHeaders(
  request: { method: string; params?: Record<string, unknown> },
  inputSchema?: unknown,
): Record<string, string> {
  const { method, params = {} } = request;
  const source = NAME_SOURCE[method];
  const name = source && params[source];
  return {
    'MCP-Protocol-Version': PROTOCOL_2026_07_28,
    'Mcp-Method': method,
    ...(typeof name === 'string' && { 'Mcp-Name': encodeHeaderValue(name) }),
    ...buildParamHeaders(inputSchema, params['arguments'], encodeHeaderValue),
  };
}
