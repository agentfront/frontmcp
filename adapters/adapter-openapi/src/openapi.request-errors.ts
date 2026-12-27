import { RequestBuildError, type McpOpenAPITool, type ParameterLocation } from 'mcp-from-openapi';

import { InvalidInputError, PublicMcpError } from '@frontmcp/sdk';

import { isToken } from './openapi.wire-texts';

// No message of a request that can't be built holds a value: `inputTransforms` can put a secret of the server in the
// input, and the credentials are values of the request too.

/** What a parameter, or a property of the body, is called in a message. */
export function labelOf({ type, key }: { type: ParameterLocation; key: string }): string {
  return type === 'body' ? `body property '${key}'` : `${type} parameter '${key}'`;
}

/** An input the operation can't be sent with. */
export function refusedInput(tool: McpOpenAPITool, problem: string): InvalidInputError {
  return new InvalidInputError(`${problem} (operation '${tool.name}')`);
}

/** A value of an input transform the operation can't be sent with: no call can change that. */
export function refusedValue(tool: McpOpenAPITool, problem: string): Error {
  return new Error(`inputTransforms: ${problem} (operation '${tool.name}')`);
}

/** A path parameter that would name another path than the operation's. */
export function refusedPath(tool: McpOpenAPITool, key: string, problem: string): PublicMcpError {
  return new PublicMcpError(
    `Path parameter '${key}' of operation '${tool.name}' ${problem}`,
    'INVALID_PATH_PARAMETER',
    400,
  );
}

/** The path parameters together would name another path than the operation's. */
export function refusedPaths(tool: McpOpenAPITool): PublicMcpError {
  return new PublicMcpError(
    `The path parameters of operation '${tool.name}' do not resolve to its path`,
    'INVALID_PATH_PARAMETER',
    400,
  );
}

/** A value a header can't carry. */
export function refusedHeaderValue(tool: McpOpenAPITool, key: string, problem: string): PublicMcpError {
  return new PublicMcpError(
    `Invalid header value for '${key}': ${problem} (operation '${tool.name}')`,
    'INVALID_HEADER_VALUE',
    400,
  );
}

/** What the library says about a request it does not build. */
interface FailureContext {
  param?: string;
  location?: ParameterLocation;
  header?: string;
  cookie?: string;
}

/**
 * The error for a request `buildHttpRequest` does not build. Its message is not repeated: it can hold a value, or the
 * path with the values of its parameters.
 */
export function unbuiltRequest(tool: McpOpenAPITool, error: unknown): Error {
  const context: FailureContext = error instanceof RequestBuildError ? (error.context ?? {}) : {};
  const { param: key, location: type, header, cookie } = context;
  // A query that is one value takes neither a credential nor the query of the path: the input has no part in it
  if ('wholeQuery' in context) {
    const other = key === undefined ? 'the query in its path' : 'its credential';
    return new Error(`The query of operation '${tool.name}' cannot carry ${other}`);
  }
  const problem = 'cannot be sent as the document describes it';
  if (key !== undefined && type === 'path') return refusedPath(tool, key, problem);
  if (key !== undefined && type !== undefined) return refusedInput(tool, `${labelOf({ type, key })} ${problem}`);
  if ('template' in context) return refusedPaths(tool);
  const name = header ?? cookie;
  if (name !== undefined && !isToken(name)) {
    const kind = header === undefined ? 'cookie' : 'header';
    return new Error(`Invalid ${kind} name: '${name}' in operation '${tool.name}'. It has to be a valid token.`);
  }
  return new Error(`The request of operation '${tool.name}' cannot be built from its document`);
}
