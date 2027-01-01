import type { McpOpenAPITool, ParameterMapper, ResolvedSecurity } from 'mcp-from-openapi';

import type { PreparedParameter } from './openapi.request-parameters';
import { headerTextProblem, isCookieCredential } from './openapi.wire-texts';

const PLACE_NAMES = { path: 'Path parameter', query: 'Query parameter', header: 'Header', cookie: 'Cookie' };

/** The credentials of a request, and the names they are sent under, which no parameter of the input may have. */
export class RequestCredentials {
  /** The names by place, which each parameter of the request is compared with. */
  private readonly sent = new Map<keyof typeof PLACE_NAMES, ReadonlySet<string>>();

  constructor(
    private readonly tool: McpOpenAPITool,
    private readonly security: ResolvedSecurity,
  ) {}

  /** The names of the credentials in a place: the ones the request has, and the ones its operation can have. */
  namesIn(place: keyof typeof PLACE_NAMES): string[] {
    const declared = this.tool.mapper.filter(({ security, type }) => security && type === place);
    return [...new Set([...this.sentIn(place), ...declared.map(({ key }) => key)])];
  }

  /** Checks that a parameter of the input is not sent under the name of a credential the request has. */
  assertNotNamed({ type, key }: ParameterMapper): void {
    if (type === 'body') return;
    // HTTP reads the name of a header in any case, and the cookies are one header
    const name = type === 'header' ? key.toLowerCase() : key;
    const isCookies = type === 'header' && name === 'cookie' && this.sentNamesIn('cookie').size > 0;
    if (!this.sentNamesIn(type).has(name) && !isCookies) return;
    throw new Error(
      `${PLACE_NAMES[type]} collision: '${key}' is provided both as user input and security parameter. ` +
        `This could indicate a security misconfiguration in operation '${this.tool.name}'.`,
    );
  }

  /** The credentials in the query and in cookies as parameters. One without a value keeps its name from the input. */
  asParameters(): PreparedParameter[] {
    return (['query', 'cookie'] as const).flatMap((type) => {
      const values = (type === 'query' ? this.security.query : this.security.cookies) ?? {};
      return this.namesIn(type).map((key) => ({
        mapper: { type, key, inputKey: key, security: { scheme: key, type: 'apiKey' } } as ParameterMapper,
        value: isSupplied(values, key) ? this.textOf(type, key, values[key]) : undefined,
      }));
    });
  }

  /** The credentials in headers. */
  headers(): [name: string, value: string][] {
    const { headers } = this.security;
    return this.sentIn('header').map((name) => [name, this.textOf('header', name, headers[name])]);
  }

  /** The same names to compare others with: those of headers in lower case. */
  private sentNamesIn(place: keyof typeof PLACE_NAMES): ReadonlySet<string> {
    const known = this.sent.get(place);
    if (known) return known;
    const names = new Set(this.sentIn(place).map((name) => (place === 'header' ? name.toLowerCase() : name)));
    this.sent.set(place, names);
    return names;
  }

  /** The names of the credentials the request has in a place. */
  private sentIn(place: keyof typeof PLACE_NAMES): string[] {
    const { headers, query, cookies } = this.security;
    const values = { path: {}, query, header: headers, cookie: cookies }[place] ?? {};
    const names = Object.keys(values).filter((name) => isSupplied(values, name));
    return place === 'cookie' ? [...names, ...cookieNamesIn(headers)] : names;
  }

  /** The text of a credential, which no message about it holds. */
  private textOf(type: 'query' | 'header' | 'cookie', name: string, value: unknown): string {
    if (typeof value === 'object' && value !== null) {
      throw new Error(
        `security ${type} parameter '${name}' cannot be ${Array.isArray(value) ? 'an array' : 'an object'}`,
      );
    }
    // HTTP drops the space around the value of a header
    const text = type === 'header' ? String(value).trim() : String(value);
    const problem = type === 'header' ? headerTextProblem(text) : undefined;
    if (problem === undefined && (type !== 'cookie' || isCookieCredential(text))) return text;
    throw new Error(
      `The credential for ${type} '${name}' of operation '${this.tool.name}' ` +
        (problem ?? 'contains characters a cookie cannot carry'),
    );
  }
}

/** The names of the cookies a credential for the header `Cookie` holds. */
function cookieNamesIn(headers: Record<string, unknown>): string[] {
  const cookies = Object.keys(headers).filter((name) => name.toLowerCase() === 'cookie' && isSupplied(headers, name));
  const pairs = cookies.flatMap((name) => String(headers[name]).split(';'));
  return pairs.map((pair) => pair.split('=', 1)[0].trim()).filter((name) => name !== '');
}

/** Whether a resolver gave a value for a credential, which its answer may name without one. */
function isSupplied(values: Record<string, unknown>, name: string): boolean {
  return Object.hasOwn(values, name) && values[name] !== undefined && values[name] !== null;
}
