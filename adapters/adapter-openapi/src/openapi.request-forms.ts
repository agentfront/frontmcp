import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { mediaTypeKindOf } from './openapi.media-type';
import { labelOf, refusedInput } from './openapi.request-errors';
import { ObjectNames, sendsPropertiesApart, type StyledValue } from './openapi.request-names';
import { textsOf } from './openapi.request-texts';

/** A form of a request: its body, its whole query, or the value of one parameter. */
export interface Form {
  type: 'query' | 'body';
  isMultipart?: boolean;
  /** The Encoding Object of each field that has one. */
  encoding?: unknown;
  /** The schema of each field the document declares. */
  declared: ReadonlyMap<string, unknown>;
  /** The properties the server fills in each field that is an object. */
  injected?: ReadonlyMap<string | undefined, readonly string[] | undefined>;
  /** The fields the server fills. */
  filled?: readonly string[];
  /** The names of the credentials in the same place. */
  credentials?: readonly string[];
}

type FormEncoding = Pick<Form, 'encoding'>;

interface FieldEncoding {
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
  contentType?: string;
  headers?: object;
}

/**
 * The fields of a form as `buildHttpRequest` takes them. A field that is `null` is left out: a form has no `null`.
 *
 * @throws InvalidInputError for a field the API would read as another one, or as several values
 */
export function formFieldsOf(
  tool: McpOpenAPITool,
  form: Form,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const given = Object.entries(input)
    .map(([name, item]): [string, unknown] => [name, Array.isArray(item) ? item.map(sentValueOf) : sentValueOf(item)])
    .filter(([, item]) => item !== undefined && item !== null);
  const fields = new Map(
    [...form.declared.keys(), ...given.map(([name]) => name)].map((name) => [name, fieldOf(form, name)]),
  );
  const names = new ObjectNames(tool, [...fields.values()], form.credentials);

  return Object.fromEntries(
    given.map(([name, item]): [string, unknown] => {
      const field = fields.get(name) as StyledValue;
      const encoding = encodingOf(form, name);
      if (encoding && isStyled(encoding) && !isBinary(item) && !holdsFile(item)) {
        const object = isRecord(item) && sendsPropertiesApart(field) ? item : undefined;
        // The lengths of its names come first, and then its texts, which limit how deep the names nest
        if (object) names.assertLengths(field, object);
        const texts = textsOf(tool, field, item);
        if (object) names.assertOwn(field, object);
        return [name, texts];
      }
      return [name, contentOf(tool, form, field, encoding, item)];
    }),
  );
}

/**
 * The Encoding Object of each field of a multipart body that is a list with a file. The library sends the items of a list
 * as parts of their own only where the field has one, and refuses one with a style, which is for texts. Of that one the
 * headers stay: beside a style, the `contentType` does not count.
 */
export function encodingOfFileLists(form: FormEncoding, fields: Record<string, unknown> = {}): Record<string, object> {
  const lists = Object.keys(fields).filter((name) => holdsFile(fields[name]));
  return Object.fromEntries(
    lists.map((name) => {
      const encoding = encodingOf(form, name);
      return [name, encoding && isStyled(encoding) ? { headers: encoding.headers } : (encoding ?? {})];
    }),
  );
}

/** The value of a field that is sent in a media type: each item of a list by itself, unless the list is one part. */
function contentOf(
  tool: McpOpenAPITool,
  form: Form,
  field: StyledValue,
  encoding: FieldEncoding | undefined,
  item: unknown,
): unknown {
  const itemValue: StyledValue = { type: field.type, key: field.key, schema: undefined, isInjected: field.isInjected };
  if (isBinary(item)) {
    if (form.isMultipart) return item;
    throw refusedInput(tool, `${labelOf(field)} cannot be a file, which only multipart/form-data carries`);
  }
  if (Array.isArray(item)) {
    if (encoding || form.isMultipart) return item.map((inner) => contentOf(tool, form, field, encoding, inner));
    // Each item is a pair of its own, an object or a list as its JSON text
    return item.map((inner) => {
      if (isRecord(inner) || Array.isArray(inner)) return inner;
      return isBinary(inner) ? contentOf(tool, form, field, encoding, inner) : textsOf(tool, itemValue, inner);
    });
  }
  if (isRecord(item) && encoding?.contentType !== undefined && mediaTypeKindOf(encoding.contentType) === 'form') {
    new ObjectNames(tool, []).assertOwn({ ...itemValue, schema: field.schema }, item);
  }
  return typeof item === 'string' ? textsOf(tool, itemValue, item) : item;
}

function fieldOf(form: Form, name: string): StyledValue {
  const field = {
    type: form.type,
    key: name,
    schema: form.declared.get(name),
    injected: form.injected?.get(name),
    isInjected: form.filled?.includes(name),
  };
  const encoding = encodingOf(form, name);
  if (!encoding || !isStyled(encoding)) return { ...field, explode: false };
  const { style, explode, allowReserved } = encoding;
  // The parts of a multipart body are sent without escaping
  return { ...field, style, explode, allowReserved: allowReserved && !form.isMultipart };
}

/** The fields of the form that an entry of the mapper is, or is a field of, which have an Encoding Object. */
export function encodedFieldsOf({ type, serialization }: ParameterMapper): StyledValue[] {
  const { contentType = '', encoding } = (serialization ?? {}) as { contentType?: string; encoding?: unknown };
  const kind = mediaTypeKindOf(contentType);
  if ((kind !== 'form' && kind !== 'multipart') || !isRecord(encoding)) return [];
  const form: Form = { type: type === 'query' ? 'query' : 'body', encoding, declared: new Map() };
  return Object.keys(encoding).map((name) => fieldOf(form, name));
}

function encodingOf({ encoding }: FormEncoding, name: string): FieldEncoding | undefined {
  const own = isRecord(encoding) && Object.hasOwn(encoding, name) ? encoding[name] : undefined;
  return isRecord(own) ? own : undefined;
}

/** Whether a field is sent as a query parameter is, rather than in a media type. */
function isStyled({ style, explode, allowReserved }: FieldEncoding): boolean {
  return style !== undefined || explode !== undefined || allowReserved !== undefined;
}

/** The value a form is sent with: bytes as a file, and a `Date` or another value with a JSON form of its own as that. */
function sentValueOf(value: unknown): unknown {
  const bytes = bytesOf(value);
  if (bytes !== undefined) return bytes;
  const { toJSON } = (value ?? {}) as { toJSON?: unknown };
  return typeof toJSON === 'function' ? toJSON.call(value) : value;
}

/** The bytes a value is made of, as `buildHttpRequest` takes a file, or `undefined` for a value that is no bytes. */
export function bytesOf(value: unknown): Blob | Uint8Array | undefined {
  if (value instanceof Blob || value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : undefined;
}

/** Whether a value is sent as a file. */
function isBinary(value: unknown): boolean {
  return value instanceof Blob || value instanceof Uint8Array;
}

function holdsFile(value: unknown): boolean {
  return Array.isArray(value) && value.some(isBinary);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isBinary(value);
}
