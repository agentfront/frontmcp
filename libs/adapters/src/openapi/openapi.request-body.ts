/** The body of a request, as the JSON or the text that its operation declares. */
import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { isJsonObject } from './openapi.names';

const JSON_TYPE = 'application/json';

/** The input that is the whole body, by its name in `body`, and the media type of one that is a text. */
export interface WholeBody {
  key: string;
  textType?: string;
}

function mediaTypeOf({ serialization }: ParameterMapper): string {
  return serialization?.contentType?.split(';', 1)[0].trim().toLowerCase() || JSON_TYPE;
}

function isJsonType(mediaType: string): boolean {
  return mediaType === JSON_TYPE || mediaType.endsWith('+json');
}

function isTextType(mediaType: string): boolean {
  return /^text\/|[/+]xml$/.test(mediaType) && !mediaType.startsWith('image/');
}

/** The whole body an input is, or `undefined` for a field of a body and for a file, which are sent in a JSON object. */
export function wholeBodyOf(mapper: ParameterMapper): WholeBody | undefined {
  if (!mapper.wholeBody) return undefined;
  const mediaType = mediaTypeOf(mapper);
  if (isJsonType(mediaType)) return { key: mapper.key };
  if (!isTextType(mediaType)) return undefined;
  return { key: mapper.key, textType: mediaType.includes('*') ? 'text/plain' : mapper.serialization?.contentType };
}

/**
 * The text of a request body, with its `content-type` set in `headers` where they have none.
 *
 * @param body - The body of {@link RequestConfig}, or what an option made of it
 * @param wholeBody - The `wholeBody` of the same request: the value of that one input is sent, not an object that holds it
 */
export function serializeBody(body: unknown, headers: Headers, wholeBody?: WholeBody): string {
  const isWhole = wholeBody && isJsonObject(body) && Object.keys(body).join() === wholeBody.key;
  const value = isWhole ? body[wholeBody.key] : body;
  if (isWhole && wholeBody.textType && typeof value === 'string') {
    if (!headers.has('content-type')) headers.set('content-type', wholeBody.textType);
    if (!isJsonType(headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '')) return value;
  }
  if (!headers.has('content-type')) headers.set('content-type', JSON_TYPE);
  return JSON.stringify(value);
}

/** The operations whose body is sent as `application/json` though the document gives it another media type. */
export function operationsSentAsJson(tools: readonly McpOpenAPITool[], isTypeGiven: boolean): string[] {
  return tools.flatMap(({ mapper, metadata }) => {
    const entry = mapper.find(({ type, security }) => type === 'body' && !security);
    const mediaType = entry && mediaTypeOf(entry);
    if (!entry || !mediaType || mediaType === JSON_TYPE || (isTypeGiven && isJsonType(mediaType))) return [];
    if (wholeBodyOf(entry)?.textType) return [];
    return [`${metadata.method.toUpperCase()} ${metadata.path}: ${mediaType}`];
  });
}
