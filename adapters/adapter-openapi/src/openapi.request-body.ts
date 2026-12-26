import { buildHttpRequest, type McpOpenAPITool, type ParameterMapper } from 'mcp-from-openapi';

import { injectedPropertiesOf, isInjected } from './openapi.injected-places';
import {
  isMediaRange,
  MEDIA_TYPE_OF_KIND,
  mediaTypeKindOf,
  takesJson,
  takesPlainText,
  type MediaTypeKind,
} from './openapi.media-type';
import { refusedInput, unbuiltRequest } from './openapi.request-errors';
import { bytesOf, encodingOfFileLists, formFieldsOf, type Form } from './openapi.request-forms';
import { ObjectNames, type StyledValue } from './openapi.request-names';
import { textsOf } from './openapi.request-texts';
import { declaredProperty, declaredPropertyNames } from './openapi.schema-check';

/**
 * The body entries of an operation's mapper: its properties, or the one input that is the whole body.
 *
 * @throws Error when an entry is the whole body and another one is a body too
 */
export function bodyEntriesOf(tool: McpOpenAPITool): ParameterMapper[] {
  const entries = tool.mapper.filter((mapper) => mapper.type === 'body' && !mapper.security);
  if (entries.length > 1 && entries.some(({ wholeBody }) => wholeBody)) {
    throw new Error(
      `The mapper of operation '${tool.name}' has an entry for the whole body beside another one for the body`,
    );
  }
  return entries;
}

/**
 * The media type an operation's body is sent in, and how a value is written in it. In a range of media types, bytes are
 * sent in the type they have, a text as one where the range takes it or is one of files, and any other value as JSON.
 */
export function bodyMediaTypeOf(entries: ParameterMapper[], body: unknown): { mediaType: string; kind: MediaTypeKind } {
  const [declared = MEDIA_TYPE_OF_KIND.json] = entries.flatMap(({ serialization }) => serialization?.contentType ?? []);
  const isBinary = entries[0]?.wholeBody && entries[0].serialization?.binary;
  if (!isMediaRange(declared)) return { mediaType: declared, kind: isBinary ? 'other' : mediaTypeKindOf(declared) };
  if (isBinary || isBytes(body)) {
    return { mediaType: (body instanceof Blob && body.type) || 'application/octet-stream', kind: 'other' };
  }
  if (typeof body === 'string') {
    if (takesPlainText(declared)) return { mediaType: 'text/plain', kind: 'other' };
    if (!takesJson(declared)) return { mediaType: 'application/octet-stream', kind: 'other' };
  }
  return { mediaType: MEDIA_TYPE_OF_KIND.json, kind: 'json' };
}

/**
 * The request with its body in the media type of the operation. A `null` is a body in JSON, and none in another type. A
 * `content-type` the headers name already stays, unless the body is a form of another type.
 */
export function withBody<T extends { headers: Headers }>(
  tool: McpOpenAPITool,
  request: T,
  rawBody: unknown,
): T & { body?: BodyInit; rawBody?: unknown } {
  const { headers } = request;
  const { mediaType, kind } = bodyMediaTypeOf(bodyEntriesOf(tool), rawBody);
  if (rawBody === undefined || (rawBody === null && kind !== 'json')) return request;
  const { body, contentType = mediaType } = serializeBody(tool, rawBody);

  const named = headers.get('content-type');
  const isFormAsNamed = kind === 'form' && named !== null && mediaTypeKindOf(named) === 'form';
  if (body instanceof FormData) headers.delete('content-type');
  else if (named === null || kind === 'multipart' || (kind === 'form' && !isFormAsNamed)) {
    headers.set('content-type', contentType);
  }
  return { ...request, body, rawBody };
}

/**
 * The body in the media type of the operation: a text, a `FormData` or a `Blob` for `multipart/form-data`, or the bytes
 * of a binary body. A `Blob` has the content type to send it with.
 */
function serializeBody(tool: McpOpenAPITool, rawBody: unknown): { body: BodyInit; contentType?: string } {
  const entries = bodyEntriesOf(tool);
  const { mediaType, kind } = bodyMediaTypeOf(entries, rawBody);
  // A `bodyMapper` can return a form that is written already
  if (kind === 'form' && rawBody instanceof URLSearchParams) return { body: rawBody.toString() };
  if (kind === 'multipart' && rawBody instanceof FormData) return { body: rawBody };

  const isForm = kind === 'form' || kind === 'multipart';
  const isBinary =
    kind === 'other' && ((entries[0]?.wholeBody && entries[0].serialization?.binary) || isBytes(rawBody));
  const declared = encodingOf(entries);
  const fields = isForm
    ? formOf(tool, entries, { isMultipart: kind === 'multipart', encoding: declared }, rawBody)
    : undefined;
  const content = fields ?? (kind === 'json' ? rawBody : textOrBytesOf(tool, rawBody, isBinary));
  const encoding = { ...declared, ...encodingOfFileLists({ encoding: declared }, fields) };
  // The library compares the media type of a body as it is written, with its parameters
  const contentType = kind === 'other' ? mediaType : MEDIA_TYPE_OF_KIND[kind];
  const serialization = { contentType, encoding, binary: isBinary } as ParameterMapper['serialization'];
  const whole: ParameterMapper = { inputKey: 'body', key: 'body', type: 'body', wholeBody: true, serialization };
  const operation: McpOpenAPITool = {
    ...tool,
    mapper: [whole],
    metadata: { ...tool.metadata, method: 'post', path: '/' },
  };

  try {
    const request = buildHttpRequest(operation, { body: content }, { baseUrl: '' });
    return { body: request.body as BodyInit, contentType: isForm ? request.headers['content-type'] : undefined };
  } catch (error) {
    if (isForm) throw unbuiltRequest(tool, error);
    throw new Error(
      `Failed to serialize request body for tool '${tool.name}'. ` +
        `Body may contain circular references, BigInt, or non-serializable values.`,
      { cause: error },
    );
  }
}

/** The Encoding Object of each field. An entry for one property has its own. */
function encodingOf(entries: ParameterMapper[]): Record<string, unknown> {
  const maps = entries.map(({ serialization }) => serialization?.encoding ?? {});
  return Object.fromEntries(maps.flatMap((map) => Object.entries(map)));
}

/** A body that is no form and no JSON: a text has to have a UTF-8 form, and a binary body is a text or bytes. */
function textOrBytesOf(tool: McpOpenAPITool, rawBody: unknown, isBinary: boolean | undefined): unknown {
  if (typeof rawBody === 'string') return textsOf(tool, { type: 'body', key: 'body', schema: undefined }, rawBody);
  if (!isBinary) return rawBody;
  if (typeof rawBody !== 'object') return String(rawBody);
  if (!isBytes(rawBody)) throw refusedInput(tool, 'The body is sent as it is, so it has to be a text or bytes');
  return rawBody;
}

function isBytes(body: unknown): boolean {
  return bytesOf(body) !== undefined || body instanceof ReadableStream;
}

/** The fields of a form body. In a body that is one input, the input chooses the names. */
function formOf(
  tool: McpOpenAPITool,
  entries: ParameterMapper[],
  { isMultipart, encoding }: Pick<Form, 'isMultipart' | 'encoding'>,
  rawBody: unknown,
): Record<string, unknown> {
  // A list, a `Map` or a `Blob` has no fields to read
  if (Object.prototype.toString.call(rawBody) !== '[object Object]') {
    throw refusedInput(tool, 'The body is sent as a form, so it has to be an object');
  }
  const document = tool.inputSchema;
  const schemaOf = ({ inputKey }: ParameterMapper): unknown => declaredProperty(document, document, inputKey);
  const form = { type: 'body' as const, isMultipart, encoding };
  const fields = rawBody as Record<string, unknown>;

  const [first] = entries;
  if (!first?.wholeBody) {
    const declared = new Map(entries.map((entry) => [entry.key, schemaOf(entry)]));
    const injectedIn = ({ inputKey }: ParameterMapper) => injectedPropertiesOf(tool, inputKey).get(undefined);
    const injected = new Map(entries.map((entry) => [entry.key, injectedIn(entry)]));
    const filled = entries.filter(({ inputKey }) => isInjected(tool, inputKey)).map(({ key }) => key);
    return formFieldsOf(tool, { ...form, declared, injected, filled }, fields);
  }
  const injected = injectedPropertiesOf(tool, first.inputKey);
  const whole: StyledValue = {
    type: 'body',
    key: first.key,
    schema: schemaOf(first),
    injected: injected.get(undefined),
    isInjected: isInjected(tool, first.inputKey),
  };
  new ObjectNames(tool, [whole]).assertOwn(whole, fields);
  const names = declaredPropertyNames(document, whole.schema);
  const declared = new Map(names.map((name) => [name, declaredProperty(document, whole.schema, name)]));
  // The whole body, or the fields of the names the server fills
  const filled = whole.isInjected ? Object.keys(fields) : whole.injected;
  return formFieldsOf(tool, { ...form, declared, injected, filled }, fields);
}

/**
 * The bytes of a request's body as `fetch` sends them; a text stays one. The headers get the content type of a
 * `FormData`, which names its boundary.
 */
export async function encodeBody(request: {
  body?: BodyInit | null;
  headers: Headers;
}): Promise<string | Uint8Array<ArrayBuffer> | undefined> {
  const { body, headers } = request;
  if (body === undefined || body === null || typeof body === 'string') return body ?? undefined;
  const encoded = new Response(body);
  const contentType = encoded.headers.get('content-type');
  if (contentType !== null && !headers.has('content-type')) headers.set('content-type', contentType);
  return new Uint8Array(await encoded.arrayBuffer());
}
