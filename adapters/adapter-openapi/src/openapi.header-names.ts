import type { McpOpenAPITool } from 'mcp-from-openapi';

/** Headers the HTTP client writes for the connection. */
const CONNECTION = [
  'connection',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/** Headers that belong to the media types and the credentials of a request. */
const OF_THE_REQUEST = [
  'accept',
  'authorization',
  'content-type',
  'cookie',
  'proxy-authenticate',
  'proxy-authorization',
];

/** Headers by which a proxy or a framework reads another method, URL or host than the request has. */
const ROUTING = [
  'forwarded',
  'x-host',
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-host',
  'x-original-method',
  'x-original-uri',
  'x-original-url',
  'x-rewrite-url',
];

/** Headers in which a proxy names the address of the client, beside `Forwarded` and `X-Forwarded-For`. */
const CLIENT_ADDRESS = [
  'cf-connecting-ip',
  'cf-connecting-ipv6',
  'client-ip',
  'fastly-client-ip',
  'fly-client-ip',
  'true-client-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'x-original-forwarded-for',
  'x-real-ip',
  'x-remote-addr',
  'x-remote-ip',
];

const RESERVED = new Set([...CONNECTION, ...OF_THE_REQUEST, ...ROUTING, ...CLIENT_ADDRESS]);

/**
 * Whether a header is set by the server that calls the API, never by an argument of a call: the headers
 * `mcp-from-openapi` makes no input of, and others that say where a request goes or which client asks. Names are
 * compared in any case, and `_` counts as `-`, as many servers read it.
 */
export function isReservedHeader(name: string): boolean {
  const read = name.toLowerCase().replaceAll('_', '-');
  return RESERVED.has(read) || read.startsWith('x-forwarded-');
}

/** The tool without the inputs that are sent as a header {@link isReservedHeader} names. */
export function withoutReservedInputs(tool: McpOpenAPITool): McpOpenAPITool {
  const isLeftOut = ({ type, key, security }: McpOpenAPITool['mapper'][number]) =>
    type === 'header' && !security && isReservedHeader(key);
  const leftOut = new Set(tool.mapper.filter(isLeftOut).map(({ inputKey }) => inputKey));
  if (leftOut.size === 0) return tool;
  const { properties = {}, required, ...schema } = tool.inputSchema;
  const kept = required?.filter((name) => !leftOut.has(name));
  return {
    ...tool,
    mapper: tool.mapper.filter((mapper) => !isLeftOut(mapper)),
    inputSchema: {
      ...schema,
      properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !leftOut.has(name))),
      ...(kept?.length && { required: kept }),
    },
  };
}
