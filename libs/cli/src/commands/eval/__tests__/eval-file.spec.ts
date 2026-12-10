import { loadYaml } from '@frontmcp/utils';

import { parseEvalSuite, parsePassRate } from '../eval-file';

const parseYaml = (text: string) => loadYaml(text);

describe('parseEvalSuite', () => {
  it('reads a YAML suite', () => {
    const suite = parseEvalSuite(
      `provider: openai
model: gpt-4.1
runs: 3
cases:
  - name: adds
    prompt: What is 2 + 3?
    expect:
      tool: add
      args: { a: 2, b: 3 }
      resultContains: "5"
  - name: greets
    prompt: Say hi to Ada
    expect:
      - tool: greet
        args:
          name: { $contains: ada }
`,
      'suite.yaml',
      parseYaml,
    );
    expect(suite).toEqual({
      provider: 'openai',
      model: 'gpt-4.1',
      runs: 3,
      cases: [
        { name: 'adds', prompt: 'What is 2 + 3?', expect: { tool: 'add', args: { a: 2, b: 3 }, resultContains: '5' } },
        { name: 'greets', prompt: 'Say hi to Ada', expect: [{ tool: 'greet', args: { name: { $contains: 'ada' } } }] },
      ],
    });
  });

  it('reads a JSON suite', () => {
    const json = JSON.stringify({ cases: [{ name: 'adds', prompt: '2 + 3?', expect: { tool: 'add' } }] });
    expect(parseEvalSuite(json, 'suite.json', parseYaml).cases).toHaveLength(1);
  });

  it('names the file and every invalid field', () => {
    expect(() => parseEvalSuite('{', 'suite.json', parseYaml)).toThrow('suite.json is not valid JSON');
    expect(() =>
      parseEvalSuite(
        JSON.stringify({ provider: 'gemini', cases: [{ name: 'x', expect: {}, extra: 1 }] }),
        'suite.json',
        parseYaml,
      ),
    ).toThrow(
      /suite\.json is not a valid eval file:\n {2}provider: .*\n {2}cases\.0\.prompt: .*\n {2}cases\.0\.expect: .*\n {2}cases\.0: /,
    );
    expect(() => parseEvalSuite('cases: []', 'suite.yml', parseYaml)).toThrow('cases: ');
  });
});

describe('parsePassRate', () => {
  it('takes a rate from 0 to 1 or a percentage', () => {
    expect(parsePassRate('0.8')).toBe(0.8);
    expect(parsePassRate('80%')).toBe(0.8);
    expect(parsePassRate('1')).toBe(1);
    expect(() => parsePassRate('80')).toThrow('--min-pass-rate takes a rate from 0 to 1');
    expect(() => parsePassRate('abc')).toThrow('--min-pass-rate');
    expect(parsePassRate('0')).toBe(0);
    expect(parsePassRate('0%')).toBe(0);
    for (const empty of ['', '  ', '%', ' % ']) expect(() => parsePassRate(empty)).toThrow('--min-pass-rate');
  });
});
