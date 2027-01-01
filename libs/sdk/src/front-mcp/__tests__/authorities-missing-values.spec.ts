import 'reflect-metadata';

import {
  AuthoritiesEngine,
  AuthoritiesEvaluatorRegistry,
  AuthoritiesProfileRegistry,
  type AbacOperator,
} from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { mayOmitArgument, warnAboutRulesNeedingValue } from '../authorities-missing-values.check';
import type { EntryAuthorities } from '../authorities-rules.check';

const when = (path: string, op: AbacOperator, value: unknown) => ({
  attributes: { conditions: [{ path, op, value }] },
});

function warningsOf(entries: EntryAuthorities[], profiles: Record<string, object> = {}): string[] {
  const registry = new AuthoritiesProfileRegistry();
  registry.registerAll(profiles);
  const warn = jest.fn();
  warnAboutRulesNeedingValue(new AuthoritiesEngine(registry, new AuthoritiesEvaluatorRegistry()), entries, { warn });
  return warn.mock.calls.map(([message]) => message as string);
}

describe('the warning about rules that need a value', () => {
  it('names the entry, the condition, its path and operator, and how to say what a missing value gets', () => {
    const authorities = when('claims.status', 'neq', 'the-value-of-the-rule');

    expect(warningsOf([{ label: 'Tool "close_case"', authorities }])).toEqual([
      `The authorities of Tool "close_case" deny where a value is missing: attributes.conditions[0] ('claims.status' neq). ` +
        "To admit a caller or a call without it, put the condition in an anyOf beside { path, op: 'empty', value: true }; " +
        "to say that a caller without it is refused, put { path, op: 'empty', value: false } beside it (BC2-510).",
    ]);
  });

  it('says for an argument to make it required where the entry declares it, since a list has no arguments', () => {
    const [message] = warningsOf([{ label: 'Tool "deploy"', authorities: when('input.region', 'neq', 'eu') }]);

    expect(message).toContain(
      "to refuse a call without an argument, make the argument required (`inputSchema`, a prompt's `required`, a path parameter)",
    );
    expect(message).not.toContain('value: false');

    const both = { allOf: [when('input.region', 'neq', 'eu'), when('claims.status', 'neq', 'x')] };
    const [ofBoth] = warningsOf([{ label: 'Tool "deploy"', authorities: both }]);
    expect(ofBoth).toContain('value: false }');
    expect(ofBoth).toContain('make the argument required');
  });

  it('names a rule once, with every entry that has it', () => {
    const shared = when('claims.status', 'neq', 'x');
    const entries = [
      { label: 'Tool "a"', authorities: shared },
      { label: 'Tool "b"', authorities: shared },
    ];

    expect(warningsOf(entries)).toEqual([expect.stringContaining('The authorities of Tool "a", Tool "b" deny')]);
    expect(warningsOf(entries)).toEqual([]);
  });

  it('names a profile once, with the entries that use it, and not one nobody uses', () => {
    const profiles = { active: when('claims.status', 'neq', 'x'), unused: when('claims.other', 'neq', 'x') };
    const entries = Array.from({ length: 7 }, (_, index) => ({
      label: `Tool "t${index}"`,
      authorities: index % 2 === 0 ? 'active' : ['active'],
    }));

    expect(warningsOf(entries, profiles)).toEqual([
      expect.stringContaining(
        'The authorities of profile "active" (used by Tool "t0", Tool "t1", Tool "t2", Tool "t3", Tool "t4" and 2 more) deny',
      ),
    ]);
  });

  it('asks the entry which arguments a call can leave out, and the environment which variables are set', () => {
    const mayOmit = (argument: string) => ['region', 'project.id'].includes(argument);
    const rule = (path: string) => [{ label: 'Tool "t"', authorities: when(path, 'neq', 'x'), mayOmit }];

    expect(warningsOf(rule('input.region'))).toHaveLength(1);
    expect(warningsOf(rule('input.project'))).toEqual([]);
    expect(warningsOf(rule('input.project.id'))).toHaveLength(1);
    expect(warningsOf(rule('env.PATH'))).toEqual([]);
    expect(warningsOf(rule('env.NOT_SET_IN_THIS_SPEC'))).toHaveLength(1);
    expect(warningsOf(rule('user.principal'))).toEqual([]);
  });
});

describe('mayOmitArgument', () => {
  const shape = {
    required: z.string(),
    optional: z.string().optional(),
    nullable: z.string().nullable(),
    defaulted: z.string().default('eu'),
    emptyText: z.string().default(''),
    emptyList: z.array(z.string()).default([]),
    parsed: z.preprocess(() => {
      throw new Error('not without a value');
    }, z.string()),
  };

  it.each([
    ['required', false],
    ['optional', true],
    ['nullable', true],
    ['defaulted', false],
    ['emptyText', true],
    ['emptyList', true],
    ['parsed', true],
    ['undeclared', true],
  ])('of a Zod schema: %s is %s', (name, expected) => {
    expect(mayOmitArgument({ inputSchema: shape }, name)).toBe(expected);
    expect(mayOmitArgument({ inputSchema: z.object(shape) }, name)).toBe(expected);
  });

  it('of a member of an argument: when the call can leave out the member, or the argument', () => {
    const inputSchema = {
      filter: z.object({ region: z.string(), note: z.string().optional() }),
      later: z.object({ region: z.string() }).optional(),
    };
    const paths = ['filter.region', 'filter.note', 'filter.region.code', 'later.region'];
    expect(paths.map((path) => mayOmitArgument({ inputSchema }, path))).toEqual([false, true, true, true]);
  });

  it('of a prompt: an argument it does not require', () => {
    const metadata = { arguments: [{ name: 'region', required: true }, { name: 'note' }] };
    expect(['region', 'note', 'other'].map((name) => mayOmitArgument(metadata, name))).toEqual([false, true, true]);
  });

  it('of a URI template: a parameter of its query', () => {
    const metadata = { uriTemplate: 'files://{org}/{+path*}{?page,size}' };
    expect(['org', 'path', 'page', 'size'].map((name) => mayOmitArgument(metadata, name))).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it('of a prompt or a URI template: any path with a dot, which does not read an argument of that whole name', () => {
    const prompt = { arguments: [{ name: 'file.name', required: true }] };
    const template = { uriTemplate: 'files://{file.name}/{file}' };
    expect([prompt, template].map((metadata) => mayOmitArgument(metadata, 'file.name'))).toEqual([true, true]);
    expect(mayOmitArgument(template, 'file')).toBe(false);

    const authorities = when('input.file.name', 'neq', 'draft');
    const mayOmit = (name: string) => mayOmitArgument(template, name);
    expect(warningsOf([{ label: 'Resource "file"', authorities, mayOmit }])).toHaveLength(1);
  });

  it('of an entry without arguments: any', () => {
    expect(mayOmitArgument({ name: 'a-skill' }, 'region')).toBe(true);
    expect(mayOmitArgument(undefined, 'region')).toBe(true);
  });
});
