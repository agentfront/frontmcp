/** One challenge of a `WWW-Authenticate` header (RFC 9110 section 11.6.1). */
export interface AuthChallenge {
  /** The scheme, in lower case. */
  scheme: string;
  /** Its parameters by name in lower case, unquoted. One that is there twice says nothing certain and is left out. */
  parameters: Map<string, string>;
}

const TOKEN_CHARACTER = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;
const TOKEN68_CHARACTER = /[-._~+/0-9A-Za-z]/;

/** The challenges of a `WWW-Authenticate` header, which may hold several, each with any parameters. */
export function authChallengesOf(header: string | null | undefined): AuthChallenge[] {
  const text = header ?? '';
  const challenges: AuthChallenge[] = [];
  const repeated = new Set<string>();
  let at = 0;
  const skip = (characters: string) => {
    while (at < text.length && characters.includes(text[at])) at++;
  };
  const token = () => {
    const from = at;
    while (at < text.length && TOKEN_CHARACTER.test(text[at])) at++;
    return text.slice(from, at);
  };
  const quoted = () => {
    let value = '';
    for (at++; at < text.length && text[at] !== '"'; at++) {
      if (text[at] === '\\') at++;
      value += text[at] ?? '';
    }
    at++;
    return value;
  };

  /** Passes over the one value some schemes have in place of parameters, as in `Negotiate YWJj`. */
  const skipToken68 = () => {
    const from = at;
    while (at < text.length && TOKEN68_CHARACTER.test(text[at])) at++;
    skip('=');
    skip(' \t');
    if (at < text.length && text[at] !== ',') at = from;
  };

  while (at < text.length) {
    skip(' \t,');
    const name = token().toLowerCase();
    if (!name) {
      at++;
      continue;
    }
    skip(' \t');
    if (text[at] !== '=') {
      challenges.push({ scheme: name, parameters: new Map() });
      repeated.clear();
      skipToken68();
      continue;
    }
    at++;
    skip(' \t');
    const value = text[at] === '"' ? quoted() : token();
    const parameters = challenges.at(-1)?.parameters;
    if (parameters?.has(name)) repeated.add(name);
    parameters?.set(name, value);
    if (repeated.has(name)) parameters?.delete(name);
  }
  return challenges;
}
