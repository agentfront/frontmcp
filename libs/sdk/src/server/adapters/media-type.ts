/** A Content-Type split on the semicolons outside quoted strings: the media type, then each parameter, trimmed. */
export function mediaTypeParts(header: string): string[] {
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
    } else if (char === ';') {
      parts.push(header.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(header.slice(start).trim());
  return parts;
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
