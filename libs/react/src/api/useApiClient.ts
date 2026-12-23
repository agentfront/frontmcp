/**
 * useApiClient — registers OpenAPI operations as MCP tools.
 *
 * Each operation becomes a dynamic tool that makes an HTTP request
 * using an injected HttpClient, a custom fetch, or globalThis.fetch.
 *
 * Options may be written inline: the tools are registered again only when the
 * `prefix`, the target server, or what an operation declares (its id, description,
 * method, path, input schema or parameters) changes. `baseUrl`, `headers`, `client`,
 * `fetch` and `allowPathSlashes` are read when a tool runs, from the latest committed render.
 */

import { useContext, useEffect, useRef } from 'react';

import type { CallToolResult } from '@frontmcp/sdk';
import { pathParameterProblem } from '@frontmcp/utils';

import { FrontMcpContext } from '../provider/FrontMcpContext';
import { useIsomorphicLayoutEffect } from '../utils/useIsomorphicLayoutEffect';
import type {
  ApiClientOptions,
  ApiOperation,
  ApiParameter,
  ApiParameterStyle,
  HttpClient,
  HttpRequestConfig,
} from './api.types';
import { createFetchClient } from './createFetchClient';

/** Why a tool's arguments can't be sent, with the code its error result carries. */
interface ArgumentProblem {
  code: 'INVALID_INPUT' | 'INVALID_PATH_PARAMETER';
  message: string;
}

function holdsObject(value: unknown): boolean {
  return Array.isArray(value) ? value.some(holdsObject) : isRecord(value);
}

/** An object has no text to put into a path; a list of single values is sent comma-separated. */
function objectProblem(value: unknown): string | undefined {
  if (!holdsObject(value)) return undefined;
  return Array.isArray(value) ? 'cannot be a list that holds an object' : 'cannot be an object';
}

function pathArgumentProblem(
  op: ApiOperation,
  name: string,
  value: unknown,
  allowSlashes?: boolean,
): ArgumentProblem | undefined {
  if (value === undefined || value === null) {
    const message = `Required path parameter '${name}' is missing for operation '${op.operationId}'`;
    return { code: 'INVALID_INPUT', message };
  }
  const problem = objectProblem(value) ?? pathParameterProblem(String(value), { allowSlashes });
  if (problem === undefined) return undefined;
  return {
    code: 'INVALID_PATH_PARAMETER',
    message: `Path parameter '${name}' of operation '${op.operationId}' ${problem}`,
  };
}

/**
 * The operation's path with its `{param}` placeholders filled, or the first problem with an argument that fills one.
 * A placeholder of the path's own query string (`/search?q={q}`) takes any value.
 */
function interpolatePath(
  op: ApiOperation,
  args: Record<string, unknown>,
  allowSlashes?: boolean,
): string | ArgumentProblem {
  const queryStart = op.path.includes('?') ? op.path.indexOf('?') : op.path.length;
  let problem: ArgumentProblem | undefined;
  const path = op.path.replace(/\{(\w+)\}/g, (placeholder: string, name: string, offset: number) => {
    const value = args[name];
    const text = value === undefined || value === null ? undefined : String(value);
    if (offset < queryStart) problem ??= pathArgumentProblem(op, name, value, allowSlashes);
    return text === undefined ? placeholder : encodeURIComponent(text);
  });
  return problem ?? path;
}

/** A single value as text: objects as JSON, everything else with `String()`. */
function paramText(value: unknown): string {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const QUERY_DELIMITERS: Partial<Record<ApiParameterStyle, string>> = { spaceDelimited: '%20', pipeDelimited: '%7C' };

/** An object's entries become `key=value` items when exploded, else separate `key` and `value` items. */
function serializedItems(
  value: unknown[] | Record<string, unknown>,
  explode: boolean,
  encode: (text: string) => string,
): string[] {
  if (Array.isArray(value)) return value.map((item) => encode(paramText(item)));
  return Object.entries(value).flatMap(([key, item]) =>
    explode ? [`${encode(key)}=${encode(paramText(item))}`] : [encode(key), encode(paramText(item))],
  );
}

/** One query argument as `name=value` pairs, laid out by its OpenAPI `style` and `explode`. */
function queryPairs(param: ApiParameter, value: unknown): string[] {
  const style = param.style ?? 'form';
  const explode = param.explode ?? style === 'form';
  const name = encodeURIComponent(param.name);
  if (style === 'deepObject' && isRecord(value)) {
    return Object.entries(value).map(
      ([key, item]) => `${encodeURIComponent(`${param.name}[${key}]`)}=${encodeURIComponent(paramText(item))}`,
    );
  }
  if (!Array.isArray(value) && !isRecord(value)) return [`${name}=${encodeURIComponent(paramText(value))}`];
  const items = serializedItems(value, explode, encodeURIComponent);
  if (!explode) return [`${name}=${items.join(QUERY_DELIMITERS[style] ?? ',')}`];
  return Array.isArray(value) ? items.map((item) => `${name}=${item}`) : items;
}

/** The request URL: the base URL, the filled path, and the arguments declared `in: 'query'` as the query string. */
function buildRequestUrl(baseUrl: string, path: string, op: ApiOperation, args: Record<string, unknown>): string {
  const pairs: string[] = [];
  for (const param of op.parameters ?? []) {
    if (param.in !== 'query') continue;
    const value = args[param.name];
    if (value === undefined || value === null) continue;
    pairs.push(...queryPairs(param, value));
  }
  const url = baseUrl + path;
  return pairs.length > 0 ? `${url}${url.includes('?') ? '&' : '?'}${pairs.join('&')}` : url;
}

/** A header argument in the OpenAPI `simple` style: an array's or object's items joined with commas. */
function headerText(param: ApiParameter, value: unknown): string {
  if (!Array.isArray(value) && !isRecord(value)) return paramText(value);
  return serializedItems(value, param.explode ?? false, (text) => text).join(',');
}

/** The arguments the operation declares `in: 'header'`, as request headers. */
function headerParams(op: ApiOperation, args: Record<string, unknown>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const param of op.parameters ?? []) {
    if (param.in !== 'header') continue;
    const value = args[param.name];
    if (value !== undefined && value !== null) headers[param.name] = headerText(param, value);
  }
  return headers;
}

/** What a tool's registration depends on; a change registers the operations again. */
function registrationKey(operations: ApiOperation[]): string {
  return JSON.stringify(
    operations.map((op) => [op.operationId, op.description, op.method, op.path, op.inputSchema, op.parameters ?? null]),
  );
}

export function useApiClient(options: ApiClientOptions): void {
  const { baseUrl, operations, headers, prefix = 'api', client, fetch: customFetch, allowPathSlashes } = options;
  const { getDynamicRegistry } = useContext(FrontMcpContext);
  const dynamicRegistry = getDynamicRegistry(options.server);

  const baseUrlRef = useRef(baseUrl);
  const headersRef = useRef(headers);
  const operationsRef = useRef(operations);
  const allowPathSlashesRef = useRef(allowPathSlashes);
  const clientRef = useRef<HttpClient>(client ?? createFetchClient(customFetch));

  // Set at commit, before passive effects and never during render: a render React discards must not reach a running tool
  useIsomorphicLayoutEffect(() => {
    baseUrlRef.current = baseUrl;
    headersRef.current = headers;
    operationsRef.current = operations;
    allowPathSlashesRef.current = allowPathSlashes;
    clientRef.current = client ?? createFetchClient(customFetch);
  }, [baseUrl, headers, operations, allowPathSlashes, client, customFetch]);

  const key = registrationKey(operations);

  useEffect(() => {
    const cleanups = operationsRef.current.map((registered) => {
      const execute = async (args: Record<string, unknown>): Promise<CallToolResult> => {
        const op = operationsRef.current.find((o) => o.operationId === registered.operationId) ?? registered;
        const path = interpolatePath(op, args, allowPathSlashesRef.current);
        if (typeof path !== 'string') {
          return { isError: true, content: [{ type: 'text', text: path.message }], _meta: { code: path.code } };
        }
        const resolvedHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          ...(typeof headersRef.current === 'function' ? headersRef.current() : (headersRef.current ?? {})),
          ...headerParams(op, args),
        };

        const body = args['body'];
        const method = op.method;

        const requestConfig: HttpRequestConfig = {
          method,
          url: buildRequestUrl(baseUrlRef.current, path, op, args),
          headers: resolvedHeaders,
        };

        if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
          requestConfig.body = body;
        }

        const response = await clientRef.current.request(requestConfig);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: response.status,
                statusText: response.statusText,
                data: response.data,
              }),
            },
          ],
          isError: response.status >= 400,
        };
      };

      return dynamicRegistry.registerTool({
        name: `${prefix}_${registered.operationId}`,
        description: registered.description,
        inputSchema: registered.inputSchema,
        execute,
      });
    });

    return () => {
      cleanups.forEach((fn) => {
        fn();
      });
    };
  }, [dynamicRegistry, prefix, key]);
}
