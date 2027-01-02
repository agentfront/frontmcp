/** Replaces secrets a value repeats, such as the credential of a request in the error of the API that refused it. */

import { jsonFormOf, redactParts } from './redact-parts';
import { searchFor, type SecretSearch } from './secret-search';

/**
 * A JSON value with each of the secrets replaced by `[REDACTED]` in its strings, names and numbers, also where a secret
 * is written with JSON escapes, percent-encoded or HTML-escaped. The parts that hold none are not copied. A secret
 * shorter than 4 characters is left. `onFound` is called with each secret that is replaced. A `Map`, `Set` or `Error`
 * that holds one becomes what `sanitizeToJson()` gives for it.
 */
export function redactSecrets(value: unknown, secrets: readonly string[], onFound?: (secret: string) => void): unknown {
  const search = searchFor(secrets);
  return search ? redactWith(search, value, onFound) : value;
}

/** {@link redactSecrets} with a search that is there. */
export function redactWith(search: SecretSearch, value: unknown, onFound?: (secret: string) => void): unknown {
  return redactParts(value, {
    name: (name) => search.redact(name, onFound),
    leaf: (part) => {
      if (typeof part === 'string') return search.redact(part, onFound);
      if (!search.inNumbers) return part;
      const text = String(part);
      const redacted = search.redact(text, onFound);
      return redacted === text ? part : redacted;
    },
    formOf: sanitizedFormOf,
  });
}

/** An object as `sanitizeToJson()` gives it where JSON writes nothing of it, and its JSON form otherwise. */
function sanitizedFormOf(value: object): unknown {
  if (value instanceof Map) return Object.fromEntries(Array.from(value, ([name, member]) => [String(name), member]));
  if (value instanceof Set) return [...value];
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  return jsonFormOf(value);
}
