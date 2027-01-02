/** `header` split on each `separator` outside quoted strings, trimmed. */
function splitUnquoted(header: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < header.length; index++) {
    const char = header[index];
    if (quoted) {
      if (char === '\\') index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === separator) {
      parts.push(header.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(header.slice(start).trim());
  return parts;
}

/** A Content-Type split on the semicolons outside quoted strings: the media type, then each parameter, trimmed. */
export function mediaTypeParts(header: string): string[] {
  return splitUnquoted(header, ';');
}

/** A parameter's name, lower-cased: what comes before its `=`. */
export function parameterName(parameter: string): string {
  const equals = parameter.indexOf('=');
  return (equals === -1 ? parameter : parameter.slice(0, equals)).trim().toLowerCase();
}

/** A parameter's value: a quoted string without its quotes and with its backslash escapes resolved. */
function parameterValue(parameter: string): string {
  const raw = parameter.slice(parameter.indexOf('=') + 1).trim();
  if (!raw.startsWith('"')) return raw;
  let value = '';
  for (let index = 1; index < raw.length && raw[index] !== '"'; index++) {
    if (raw[index] === '\\' && index + 1 < raw.length) index++;
    value += raw[index];
  }
  return value;
}

/** The media type of a Content-Type, lower-cased, without its parameters. */
export function mediaTypeOf(header: string): string {
  return mediaTypeParts(header)[0].toLowerCase();
}

/** The `charset` parameter of a Content-Type, lower-cased (the last one when repeated); undefined without one. */
export function charsetParameter(header: string): string | undefined {
  let charset: string | undefined;
  for (const parameter of mediaTypeParts(header).slice(1)) {
    if (parameter.includes('=') && parameterName(parameter) === 'charset') {
      charset = parameterValue(parameter).toLowerCase();
    }
  }
  return charset;
}

const JSON_AND_FORM_TYPES: readonly string[] = ['application/json', 'application/x-www-form-urlencoded'];

/**
 * The charset, lower-cased, of a JSON or form body that is not in UTF-8, which every host answers 415 to; undefined for
 * any other Content-Type. A header that lists several types counts when one of them is JSON or a form.
 */
export function unreadCharsetOf(header: string): string | undefined {
  const types = splitUnquoted(header, ',').map(mediaTypeOf);
  if (!types.some((type) => JSON_AND_FORM_TYPES.includes(type))) return undefined;
  const charset = charsetParameter(header);
  return charset === 'utf-8' ? undefined : charset;
}

/** What the answer to such a body says. */
export function unreadCharsetMessage(charset: string): string {
  return `unsupported charset "${charset.toUpperCase()}"`;
}
