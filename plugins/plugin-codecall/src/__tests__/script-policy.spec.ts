import { findScriptPolicyIssues } from '../security/script-policy';

const OPTIONS = { allowLoops: false, disabledBuiltins: [], disabledGlobals: ['fetchRates'], allowConsole: false };
const HEAD = "let one = 1;\nlet two = 2;\nconst user = await callTool('users.get', {});\n";

const messagesFor = async (script: string) =>
  (await findScriptPolicyIssues(script, OPTIONS)).map(({ code, message }) => `${code}: ${message}`);

describe('findScriptPolicyIssues and <!-- and -->', () => {
  it('asks for another way to write <!-- after an expression, in a script with a top-level await', async () => {
    expect(await messagesFor(`${HEAD}const less = one <!--two;`)).toEqual([
      expect.stringMatching(/^AMBIGUOUS_SYNTAX: .*write a comment with \/\//),
    ]);
  });

  it('asks for it also where the rest of the line closes what stands before it', async () => {
    expect(await messagesFor(`${HEAD}const list = [one <!--two, 3];`)).toEqual([
      expect.stringMatching(/^AMBIGUOUS_SYNTAX: /),
    ]);
  });

  it.each([
    ['in a string', `${HEAD}const page = '<!-- draft -->';`],
    ['in a comment', `${HEAD}// <!-- draft -->\none;`],
    ['as a comment, in a script that returns', `${HEAD}<!-- draft\nreturn one;`],
    ['as operators with spaces', `${HEAD}const less = one < !--two;`],
    ['beside an awaited value in parentheses', "await (callTool('users.get', {}));\n'<!-- draft -->';"],
  ])('accepts them %s', async (_name, script) => {
    expect(await messagesFor(script)).toEqual([]);
  });

  it('names a loop by its line in the script, whichever way the script is parsed', async () => {
    const loop = 'while (one < two) one += 1;';

    for (const script of [`let one = 1;\nlet two = 2;\n${loop}`, `${HEAD}${loop}`, `${HEAD}${loop}\nreturn one;`]) {
      const line = script.split('\n').indexOf(loop) + 1;
      expect(await findScriptPolicyIssues(script, OPTIONS)).toEqual([
        expect.objectContaining({ location: expect.objectContaining({ line }) }),
      ]);
    }
  });
});
