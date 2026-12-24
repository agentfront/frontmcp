import { analyzeScript } from '@enclave-vm/core/worker';

import type { ToolEntry } from '@frontmcp/sdk';

import { invokedToolsOf, scriptToolsOf, type ScriptToolsScope } from '../review/script-tools';

function tool(app: string, name: string, aliases?: string[]): ToolEntry {
  return { name, fullName: `${app}.${name}`, owner: { id: app }, metadata: { aliases } } as unknown as ToolEntry;
}

const scopeWith = (tools: ToolEntry[]) => ({ tools: { getTools: () => tools } }) as ScriptToolsScope;
const script = (code: string) => ({ code, analysis: analyzeScript(code) });
const any = () => true;

const LIST = tool('crm', 'users.list');
const CLOSE = tool('crm', 'users.close');
const REPORT = tool('desk', 'monthly_report', ['report']);
const TOOLS = [LIST, CLOSE, REPORT];

describe('scriptToolsOf', () => {
  it('names the tool each written name reaches, and null for a name that reaches none', () => {
    const { names } = scriptToolsOf(
      script("await callTool('monthly_report', {});\nreturn await callTool('weekly_report', {});"),
      scopeWith(TOOLS),
      any,
    );

    expect(names).toEqual({ monthly_report: 'desk.monthly_report', weekly_report: null });
  });

  it("lists the names that are not the tools' own, with the tools' names", () => {
    const { otherNames } = scriptToolsOf(
      script("await callTool('users.list', {});\nreturn await callTool('report', {});"),
      scopeWith(TOOLS),
      any,
    );

    expect(otherNames).toEqual({ report: 'monthly_report' });
  });

  it('adds the tools of the namespaces the script mentions, which it may hold under another name', () => {
    const { names } = scriptToolsOf(script('const held = users;\nreturn await held.list({});'), scopeWith(TOOLS), any);

    expect(names).toEqual({ 'users.list': 'crm.users.list', 'users.close': 'crm.users.close' });
  });

  it('adds only the tools a script may call', () => {
    const { names } = scriptToolsOf(
      script('const held = users;\nreturn await held.list({});'),
      scopeWith(TOOLS),
      (found) => found !== CLOSE,
    );

    expect(names).toEqual({ 'users.list': 'crm.users.list' });
  });

  it('adds every tool, by name and alias, when the analysis does not list each call', () => {
    const analysis = { ...analyzeScript('return 1;'), complete: false };

    const { names, otherNames } = scriptToolsOf({ code: 'return 1;', analysis }, scopeWith(TOOLS), any);

    expect(names).toEqual({
      'users.list': 'crm.users.list',
      'users.close': 'crm.users.close',
      monthly_report: 'desk.monthly_report',
      report: 'desk.monthly_report',
    });
    expect(otherNames).toEqual({});
  });

  it('answers with the tools of the moment it was made', () => {
    const registered = [...TOOLS];
    const { reached } = scriptToolsOf(script("return await callTool('users.list', {});"), scopeWith(registered), any);
    registered.length = 0;

    expect(reached('users.list')).toBe('crm.users.list');
    expect(reached('users.close')).toBe('crm.users.close');
    expect(reached('users.open')).toBeUndefined();
  });
});

describe('invokedToolsOf', () => {
  it('names the tool the one call was judged for', () => {
    const tools = invokedToolsOf(script("return await callTool('report', {});"), () => REPORT, scopeWith(TOOLS));

    expect(tools.names).toEqual({ report: 'desk.monthly_report' });
    expect(tools.otherNames).toEqual({ report: 'monthly_report' });
  });
});
