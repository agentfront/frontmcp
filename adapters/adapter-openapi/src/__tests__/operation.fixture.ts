/** Tools made from OpenAPI documents, and the requests they are sent as. */

import { OpenAPIToolGenerator, type McpOpenAPITool, type ResolvedSecurity } from 'mcp-from-openapi';

import { buildRequest, type BuildRequestOptions, type RequestConfig } from '../openapi.utils';

export const BASE_URL = 'https://api.example.com/v1';

export const NO_CREDENTIALS: ResolvedSecurity = { headers: {}, query: {}, cookies: {} };

export interface DocumentedOperation {
  path?: string;
  method?: string;
  parameters?: object[];
  requestBody?: object;
  /** The API keys the operation needs, by scheme. */
  apiKeys?: Record<string, { in: 'header' | 'query' | 'cookie'; name: string }>;
}

/** An OpenAPI 3.2 document with one operation, `op`. */
export function documentOf({ path = '/items', method, apiKeys = {}, ...operation }: DocumentedOperation): object {
  const schemes = Object.entries(apiKeys).map(([name, key]) => [name, { type: 'apiKey', ...key }]);
  return {
    openapi: '3.2.0',
    info: { title: 'Items', version: '1.0.0' },
    servers: [{ url: BASE_URL }],
    components: { securitySchemes: Object.fromEntries(schemes) },
    security: [Object.fromEntries(Object.keys(apiKeys).map((name) => [name, []]))],
    paths: {
      [path]: {
        [method ?? (operation.requestBody ? 'post' : 'get')]: {
          operationId: 'op',
          responses: { '200': { description: 'ok' } },
          ...operation,
        },
      },
    },
  };
}

/** The tool of an operation. */
export async function toolOf(operation: DocumentedOperation): Promise<McpOpenAPITool> {
  const generator = await OpenAPIToolGenerator.fromJSON(documentOf(operation));
  const [tool] = await generator.generateTools();
  return tool;
}

/** The request an operation is sent as. */
export async function requestOf(
  operation: DocumentedOperation,
  input: Record<string, unknown>,
  { security = NO_CREDENTIALS, ...options }: BuildRequestOptions & { security?: ResolvedSecurity } = {},
): Promise<RequestConfig> {
  return buildRequest(await toolOf(operation), input, security, BASE_URL, options);
}

/** Where a request goes, after the base URL. */
export function targetOf({ url }: RequestConfig): string {
  return url.slice(BASE_URL.length);
}
