import type { CodeCallVmPreset } from '../codecall.types';
import { resolveVmOptions } from '../providers/code-call.config';
import { findScriptPolicyIssues } from '../security/script-policy';

const PRESETS: CodeCallVmPreset[] = ['locked_down', 'secure', 'balanced', 'experimental'];

const SCRIPTS = [
  ['Reflect', 'return Reflect.ownKeys({ id: 1 });'],
  ['Proxy', 'const wrapped = new Proxy({}, {});\nreturn wrapped;'],
  ['globalThis', "return globalThis['JSON'];"],
] as const;

const EMPTY_LISTS = { allowLoops: true, disabledBuiltins: [], disabledGlobals: [], allowConsole: true };

async function messagesFor(script: string, options: Parameters<typeof findScriptPolicyIssues>[1]): Promise<string[]> {
  const issues = await findScriptPolicyIssues(script, options);
  return issues.map((issue) => `${issue.code}: ${issue.message}`);
}

describe('findScriptPolicyIssues and Reflect, Proxy and globalThis', () => {
  describe.each(PRESETS)('with the %s preset', (preset) => {
    it.each(SCRIPTS)('refuses a script that names %s', async (name, script) => {
      const options = { ...resolveVmOptions({ preset }), allowConsole: false };

      const issues = await findScriptPolicyIssues(script, options);

      expect(issues.map((issue) => [issue.code, issue.data?.['identifier']])).toEqual([
        ['DISALLOWED_IDENTIFIER', name],
      ]);
    });
  });

  it.each(SCRIPTS)('refuses a script that names %s when the disabled lists leave it out', async (name, script) => {
    expect(await messagesFor(script, EMPTY_LISTS)).toEqual([
      `DISALLOWED_IDENTIFIER: ${name} is not available in CodeCall scripts`,
    ]);
  });

  it('reports one issue, with the message of the list, when a disabled list names Reflect too', async () => {
    const options = { ...EMPTY_LISTS, disabledGlobals: ['Reflect'] };

    expect(await messagesFor('return Reflect.ownKeys({ id: 1 });', options)).toEqual([
      'DISALLOWED_IDENTIFIER: Reflect is disabled by vm.disabledGlobals',
    ]);
  });

  it('refuses a binding named Reflect or Proxy, as it does for the disabled lists', async () => {
    const script = 'const Reflect = 1;\nconst read = (Proxy) => Proxy;\nreturn read(Reflect);';

    expect(await messagesFor(script, EMPTY_LISTS)).toEqual([
      'DISALLOWED_IDENTIFIER: Reflect is not available in CodeCall scripts',
      'DISALLOWED_IDENTIFIER: Proxy is not available in CodeCall scripts',
      'DISALLOWED_IDENTIFIER: Proxy is not available in CodeCall scripts',
      'DISALLOWED_IDENTIFIER: Reflect is not available in CodeCall scripts',
    ]);
  });
});

describe('findScriptPolicyIssues and <!-- and -->', () => {
  const HEAD = "let one = 1;\nlet two = 2;\nconst user = await callTool('users.get', {});\n";

  it('asks for another way to write <!-- after an expression, in a script with a top-level await', async () => {
    expect(await messagesFor(`${HEAD}const less = one <!--two;`, EMPTY_LISTS)).toEqual([
      expect.stringMatching(/^AMBIGUOUS_SYNTAX: .*write a comment with \/\//),
    ]);
  });

  it('asks for it also in a script with a line that only the parser of the sandbox takes', async () => {
    const script = `const pick = () => {} ? 1 : 2;\n${HEAD}const less = one <!--two;`;

    expect(await messagesFor(script, EMPTY_LISTS)).toEqual([expect.stringMatching(/^AMBIGUOUS_SYNTAX: /)]);
  });

  it('asks for it also where the rest of the line closes what stands before it', async () => {
    expect(await messagesFor(`${HEAD}const list = [one <!--two, 3];`, EMPTY_LISTS)).toEqual([
      expect.stringMatching(/^AMBIGUOUS_SYNTAX: /),
    ]);
  });

  it.each([
    ['in a string', `${HEAD}const page = '<!-- draft -->';`],
    ['in a comment', `${HEAD}// <!-- draft -->\none;`],
    ['as a comment, in a script that returns', `${HEAD}<!-- draft\nreturn one;`],
    ['at the start of a line that ends a comment', `${HEAD}/* totals\n*/ --> totals\none;`],
    ['as operators with spaces', `${HEAD}const less = one < !--two;`],
    ['beside an awaited value in parentheses', "await (callTool('users.get', {}));\n'<!-- draft -->';"],
  ])('accepts them %s', async (_name, script) => {
    expect(await messagesFor(script, EMPTY_LISTS)).toEqual([]);
  });
});
