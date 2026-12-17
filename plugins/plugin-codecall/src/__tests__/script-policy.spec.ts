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
