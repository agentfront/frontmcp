import type { McpOpenAPITool, ResolvedSecurity } from 'mcp-from-openapi';

import { isCredentialName } from '@frontmcp/sdk';
import { sentCredentialTexts } from '@frontmcp/utils';

/** What a request carries, and where the parts of it come from. */
export interface SentParts {
  /** The credentials placed for the operation's security schemes. */
  credentials: ResolvedSecurity;
  /** The headers before `additionalHeaders` and `headersMapper` set theirs. */
  before: Headers;
  /** The headers that are sent. */
  headers: Headers;
  /** The arguments of the call, and whether they carry the credential of a security scheme. */
  input: unknown;
  isFromInput: (scheme: string) => boolean;
}

/**
 * The texts an answer can repeat the server's own credentials as: those placed for the operation's security schemes, and
 * those `additionalHeaders` and `headersMapper` set under a name of a credential. One that the arguments of the call
 * carry is the caller's, and is left out.
 */
export function serverCredentialTexts(tool: McpOpenAPITool, sent: SentParts): string[] {
  const { credentials, before, headers, input, isFromInput } = sent;
  const schemes = tool.mapper.filter(({ security }) => security !== undefined);
  const schemeHeaders = new Set(schemes.flatMap(({ type, key }) => (type === 'header' ? [key.toLowerCase()] : [])));
  const isCredentialHeader = ([name]: [string, string]) =>
    schemeHeaders.has(name.toLowerCase()) || isCredentialName(name);
  const placedHeaders = Object.entries(credentials.headers).filter(isCredentialHeader);
  const setHeaders = [...headers].filter((header) => before.get(header[0]) !== header[1] && isCredentialHeader(header));

  const values = [...Object.values(credentials.query), ...Object.values(credentials.cookies)];
  for (const [name, value] of [...placedHeaders, ...setHeaders]) {
    values.push(...(name.toLowerCase() === 'cookie' ? cookieValuesOf(value) : [value]));
  }
  const args = (input ?? {}) as Record<string, unknown>;
  const fromInput = schemes.flatMap(({ security, inputKey }) => {
    const value =
      security && isFromInput(security.scheme) && Object.hasOwn(args, inputKey) ? args[inputKey] : undefined;
    return typeof value === 'string' ? sentCredentialTexts(value) : [];
  });
  const callers = new Set(fromInput);
  const isServers = (value: string) => !sentCredentialTexts(value).some((text) => callers.has(text));
  return [...new Set(values.map(String).filter(isServers).flatMap(sentCredentialTexts))];
}

/** The values of the pairs in a `Cookie` header. */
function cookieValuesOf(header: string): string[] {
  return header.split(';').map((pair) => pair.slice(pair.indexOf('=') + 1).trim());
}
