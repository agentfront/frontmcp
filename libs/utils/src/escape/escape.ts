/**
 * HTML and JavaScript Escaping Utilities
 *
 * Functions for escaping strings to prevent XSS attacks in HTML output.
 *
 * @packageDocumentation
 */

/**
 * Escape HTML special characters to prevent XSS.
 *
 * Handles null/undefined by returning empty string.
 * Converts non-string values to string before escaping.
 *
 * @param str - Value to escape (will be converted to string)
 * @returns Escaped string safe for HTML content
 *
 * @example
 * ```typescript
 * escapeHtml('<script>alert("xss")</script>')
 * // Returns: '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
 *
 * escapeHtml(null)  // Returns: ''
 * escapeHtml(123)   // Returns: '123'
 * ```
 */
export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) {
    return '';
  }

  const s = String(str);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Escape string for use in HTML attributes.
 *
 * Lighter version that only escapes & and " characters,
 * suitable for attribute values that are already quoted.
 *
 * @param str - String to escape
 * @returns Escaped string safe for HTML attributes
 *
 * @example
 * ```typescript
 * escapeHtmlAttr('value with "quotes" & ampersand')
 * // Returns: 'value with &quot;quotes&quot; &amp; ampersand'
 * ```
 */
export function escapeHtmlAttr(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/**
 * Escape string for use in JavaScript string literals.
 *
 * Escapes characters that could break out of a JS string context.
 *
 * @param str - String to escape
 * @returns Escaped string safe for JS string literals
 *
 * @example
 * ```typescript
 * escapeJsString("it's a \"test\"")
 * // Returns: "it\\'s a \\\"test\\\""
 * ```
 */
export function escapeJsString(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Escape script closing tags in JSON strings to prevent XSS.
 *
 * When embedding JSON in a <script> tag, the string `</script>` will
 * prematurely close the script block. This function escapes the closing
 * tag by replacing `</` with `<\/`.
 *
 * @param jsonString - JSON string (already passed through JSON.stringify)
 * @returns Escaped JSON string safe for embedding in script tags
 *
 * @example
 * ```typescript
 * const json = JSON.stringify({ html: '</script><script>alert(1)</script>' });
 * escapeScriptClose(json);
 * // Returns: '{"html":"<\\/script><script>alert(1)<\\/script>"}'
 * ```
 */
export function escapeScriptClose(jsonString: string): string {
  return jsonString.replace(/<\//g, '<\\/');
}

/**
 * Safely serialize a value to JSON for embedding in HTML <script> tags.
 *
 * Combines JSON.stringify with escapeScriptClose to prevent XSS attacks
 * where malicious data contains `</script>` or other HTML-sensitive sequences.
 *
 * Handles edge cases:
 * - undefined: Returns 'null' (since undefined is not valid JSON)
 * - Circular references: Returns error placeholder
 * - BigInt: Converted to string representation
 * - Functions/Symbols: Omitted (standard JSON.stringify behavior)
 *
 * @param value - Value to serialize
 * @returns Escaped JSON string safe for embedding in script tags
 *
 * @example
 * ```typescript
 * const data = { html: '</script><script>alert("xss")</script>' };
 * const safe = safeJsonForScript(data);
 * // Returns: '{"html":"<\\/script><script>alert(\\"xss\\")<\\/script>"}'
 *
 * // Safe to use in:
 * // <script>const data = ${safeJsonForScript(data)};</script>
 * ```
 */
export function safeJsonForScript(value: unknown): string {
  // Handle undefined explicitly since JSON.stringify(undefined) returns undefined
  if (value === undefined) {
    return 'null';
  }

  try {
    // Use a replacer to handle BigInt values
    const jsonString = JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') {
        return val.toString();
      }
      return val;
    });

    // JSON.stringify can return undefined for some edge cases (pure symbol, function)
    if (jsonString === undefined) {
      return 'null';
    }

    return escapeScriptClose(jsonString);
  } catch {
    // Handle circular references and other stringify errors
    return '{"error":"Value could not be serialized"}';
  }
}

/**
 * Whether a UTF-16 code unit can end or rewrite a line of text output: C0 controls other than tab, DEL, C1 controls,
 * and the Unicode line and paragraph separators.
 */
function isControlCharacter(code: number): boolean {
  return (code <= 0x1f && code !== 0x09) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

const NAMED_CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  '\n': '\\n',
  '\r': '\\r',
  '\b': '\\b',
  '\f': '\\f',
  '\v': '\\v',
};

/**
 * Escape control characters so that a value always stays on one line of text output.
 *
 * Use it on values that come from callers (names, URIs, identifiers, messages from a remote peer) before they go into
 * a log line or a terminal: a raw line break would let the value forge a separate log record, and an escape character
 * could rewrite the terminal. Line feed, carriage return, backspace, form feed and vertical tab become a backslash
 * and `n`, `r`, `b`, `f` or `v`; other C0 and C1 controls, DEL, U+2028 and U+2029 become a backslash, `u` and four hex
 * digits. Tabs and every other character are kept.
 *
 * @param value - Value to escape (converted to a string first; null and undefined become an empty string)
 * @returns The value with every control character replaced by a visible escape
 *
 * @example
 * ```typescript
 * escapeControlCharacters('tool\nINFO forged entry'); // 'tool\\nINFO forged entry'
 * escapeControlCharacters('\u001b[31mred');            // '\\u001b[31mred'
 * ```
 */
export function escapeControlCharacters(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  let escaped = '';
  let copiedUpTo = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (!isControlCharacter(code)) continue;
    escaped += text.slice(copiedUpTo, index);
    escaped += NAMED_CONTROL_ESCAPES[text[index]] ?? `\\u${code.toString(16).padStart(4, '0')}`;
    copiedUpTo = index + 1;
  }
  return copiedUpTo === 0 ? text : escaped + text.slice(copiedUpTo);
}

/**
 * Controls, format characters (bidirectional, zero-width), separators other than the space, and others that are drawn
 * as nothing, such as the blank Braille pattern.
 */
const HIDDEN_CHARACTERS = /(?! )[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const NAMED_HIDDEN_ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * Escape every character that doesn't show as itself, so that a person sees all of a text they decide on.
 *
 * A line feed, carriage return and tab become a backslash and `n`, `r` or `t`; other controls, bidirectional and
 * zero-width characters, variation selectors, line separators and every space but the ordinary one become `\uXXXX`, or
 * `\u{XXXXX}` above U+FFFF.
 *
 * @example
 * ```typescript
 * escapeHiddenCharacters('pay\u202eym'); // 'pay\\u202eym'
 * ```
 */
export function escapeHiddenCharacters(text: string): string {
  return text.replace(HIDDEN_CHARACTERS, (character) => {
    const code = character.codePointAt(0) ?? 0;
    const numbered = code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
    return NAMED_HIDDEN_ESCAPES[character] ?? numbered;
  });
}
