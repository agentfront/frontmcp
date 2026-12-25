import 'reflect-metadata';

import {
  FIXTURE_COMPILERS,
  loadFixture,
  STANDARD_DECORATOR_COMPILERS,
  type FixtureCompiler,
} from '../../../__test-utils__/helpers/compiled-fixture.helpers';
import { collectFlowHookMap } from '../../../flows/flow.stages';
import { normalizeHooksFromCls } from '../../../hooks/hooks.utils';
import * as sdk from '../../../index';
import type { HookMetadata } from '../../metadata';
import { hooksOfClass } from '../class-hooks';

const LEGACY_DECORATOR_COMPILERS = FIXTURE_COMPILERS.filter((name) => !STANDARD_DECORATOR_COMPILERS.includes(name));

type Class = new () => Record<PropertyKey, unknown>;

const load = (compiler: FixtureCompiler, source: string) =>
  loadFixture<Record<string, Class>>(compiler, `import { ToolHook } from '@frontmcp/sdk';\n${source}`, {
    '@frontmcp/sdk': sdk,
  });

const listed = (hooks: readonly HookMetadata[]) =>
  hooks.map((hook) => `${hook.type} ${hook.stage}: ${hook.static ? 'static ' : ''}${hook.method}`);

describe.each(FIXTURE_COMPILERS)('the hooks of a class compiled by %s', (compiler) => {
  it('are its methods in the order they are declared, and then its static ones', () => {
    const { Audit } = load(
      compiler,
      `export class Audit {
        @ToolHook.Will('execute', { priority: 5 }) start() {}
        @ToolHook.Did('execute') end() {}
        @ToolHook.Did('execute') static total() {}
      }`,
    );

    expect(listed(hooksOfClass(Audit))).toEqual([
      'will execute: start',
      'did execute: end',
      'did execute: static total',
    ]);
    expect(hooksOfClass(Audit)[0]).toMatchObject({ flow: 'tools:call-tool', priority: 5 });
  });

  it('include those of its base classes, first', () => {
    const { Audit } = load(
      compiler,
      `class Base { @ToolHook.Will('execute') first() {} }
      class Middle extends Base { @ToolHook.Will('execute') second() {} }
      export class Audit extends Middle { @ToolHook.Will('execute') third() {} }`,
    );

    expect(listed(hooksOfClass(Audit))).toEqual(['will execute: first', 'will execute: second', 'will execute: third']);
  });

  it('keep an overridden method once, with or without a decorator of its own', () => {
    const { Plain, Redeclared, Added } = load(
      compiler,
      `class Base { @ToolHook.Will('execute', { priority: 1 }) check() {} }
      export class Plain extends Base { override check() {} }
      export class Redeclared extends Base { @ToolHook.Will('execute', { priority: 2 }) override check() {} }
      export class Added extends Base { @ToolHook.Did('execute') override check() {} }`,
    );

    expect(hooksOfClass(Plain).map((hook) => hook.priority)).toEqual([1]);
    expect(hooksOfClass(Redeclared).map((hook) => hook.priority)).toEqual([2]);
    expect(listed(hooksOfClass(Added))).toEqual(['will execute: check', 'did execute: check']);
  });

  it('keep an inherited hook beside one with another filter or appliesTo', () => {
    const { OtherFilter, NoFilter, SameFilter, OwnApp, AllApps, Default } = load(
      compiler,
      `const filter = () => true;
      class Base { @ToolHook.Will('execute', { priority: 1, filter }) check() {} }
      class Some { @ToolHook.Will('execute', { priority: 1, appliesTo: 'uncovered-apps' }) check() {} }
      class Own { @ToolHook.Will('execute', { priority: 1, appliesTo: 'own-app' }) check() {} }
      export class OtherFilter extends Base { @ToolHook.Will('execute', { priority: 2, filter: () => true }) override check() {} }
      export class NoFilter extends Base { @ToolHook.Will('execute', { priority: 2 }) override check() {} }
      export class SameFilter extends Base { @ToolHook.Will('execute', { priority: 2, filter }) override check() {} }
      export class OwnApp extends Some { @ToolHook.Will('execute', { priority: 2 }) override check() {} }
      export class AllApps extends Some { @ToolHook.Will('execute', { priority: 2, appliesTo: 'all-apps' }) override check() {} }
      export class Default extends Own { @ToolHook.Will('execute', { priority: 2 }) override check() {} }`,
    );
    const priorities = (cls: Class) => hooksOfClass(cls).map((hook) => hook.priority);

    for (const both of [OtherFilter, NoFilter, OwnApp, AllApps]) expect(priorities(both)).toEqual([1, 2]);
    for (const one of [SameFilter, Default]) expect(priorities(one)).toEqual([2]);
  });

  it('have one the class declares again where the base class has it', () => {
    const { Again, Below, Beside } = load(
      compiler,
      `const filter = () => true;
      class Base {
        @ToolHook.Will('execute') first() {}
        @ToolHook.Will('execute') second() {}
      }
      export class Again extends Base {
        @ToolHook.Will('execute') third() {}
        @ToolHook.Will('execute') override first() {}
      }
      export class Below extends Again { @ToolHook.Will('execute') override second() {} }
      export class Beside extends Base { @ToolHook.Will('execute', { filter }) override first() {} }`,
    );

    expect(listed(hooksOfClass(Again))).toEqual(['will execute: first', 'will execute: second', 'will execute: third']);
    expect(listed(hooksOfClass(Below))).toEqual(['will execute: first', 'will execute: second', 'will execute: third']);
    expect(listed(hooksOfClass(Beside))).toEqual([
      'will execute: first',
      'will execute: second',
      'will execute: first',
    ]);
  });

  it('are two where the class leaves out the priority of its base class, and one where that is 0', () => {
    const { LeftOut } = load(
      compiler,
      `class Base {
        @ToolHook.Will('execute', { priority: -10 }) first() {}
        @ToolHook.Will('execute', { priority: 0 }) second() {}
        @ToolHook.Will('execute', { priority: 10 }) third() {}
      }
      export class LeftOut extends Base {
        @ToolHook.Will('execute') override first() {}
        @ToolHook.Will('execute') override second() {}
        @ToolHook.Will('execute', { priority: 0 }) override third() {}
      }`,
    );

    expect(hooksOfClass(LeftOut).map((hook) => [hook.method, hook.priority ?? 0])).toEqual([
      ['first', -10],
      ['second', 0],
      ['third', 0],
      ['first', 0],
    ]);
  });

  it.each(['before', 'after'])(
    'are two where the class leaves out the %s of its base class, and one where it does not',
    (option) => {
      const { LeftOut, Same, Other, None } = load(
        compiler,
        `class Base { @ToolHook.Will('execute', { ${option}: ['cache'] }) check() {} }
      export class LeftOut extends Base { @ToolHook.Will('execute') override check() {} }
      export class Same extends Base { @ToolHook.Will('execute', { ${option}: ['cache'] }) override check() {} }
      export class Other extends Base { @ToolHook.Will('execute', { ${option}: ['audit'] }) override check() {} }
      export class None extends Base { @ToolHook.Will('execute', { ${option}: [] }) override check() {} }`,
      );
      const named = (cls: Class) => hooksOfClass(cls).map((hook) => hook[option as 'before' | 'after']);

      expect(named(LeftOut)).toEqual([['cache'], undefined]);
      expect([Same, Other, None].map(named)).toEqual([[['cache']], [['audit']], [[]]]);
    },
  );

  it('are those of the class where another decorator returns a Proxy or a function in its place', () => {
    const { Proxied, Called, Inheriting } = load(
      compiler,
      `const proxied = (cls: any, _context?: unknown): any => new Proxy(cls, {});
      const called = (cls: any, _context?: unknown): any => {
        const make: any = function (...args: unknown[]) { return Reflect.construct(cls, args); };
        make.prototype = cls.prototype;
        return make;
      };
      const inheriting = (cls: any, _context?: unknown): any => {
        const make: any = function (...args: unknown[]) { return Reflect.construct(cls, args, make); };
        make.prototype = Object.create(cls.prototype, { constructor: { value: make } });
        return make;
      };
      class Base { @ToolHook.Will('execute') first() {} }
      @proxied export class Proxied extends Base { @ToolHook.Will('execute') second() {} }
      @called export class Called extends Base { @ToolHook.Will('execute') static second() {} }
      @inheriting export class Inheriting extends Called { @ToolHook.Will('execute') static override second() {} }`,
    );

    expect(listed(hooksOfClass(Proxied))).toEqual(['will execute: first', 'will execute: second']);
    expect(listed(hooksOfClass(Called))).toEqual(['will execute: first', 'will execute: static second']);
    expect(listed(hooksOfClass(Inheriting))).toEqual(['will execute: first', 'will execute: static second']);
    // The function has no static method: the hook runs on the class
    expect(normalizeHooksFromCls(Called).map(({ provide }) => typeof provide)).toEqual(['function', 'function']);
    const [, { provide, metadata }] = normalizeHooksFromCls(Inheriting);
    expect(provide).toBe((metadata.target as unknown as { second: unknown }).second);
    expect(metadata.target).toBe(Object.getPrototypeOf(Inheriting.prototype).constructor);
  });

  it('are not those of a class beside it', () => {
    const { Base, One, Two } = load(
      compiler,
      `export class Base { @ToolHook.Will('execute') shared() {} }
      export class One extends Base { @ToolHook.Will('execute') one() {} }
      export class Two extends Base { @ToolHook.Will('execute') two() {} }`,
    );

    expect(listed(hooksOfClass(One))).toEqual(['will execute: shared', 'will execute: one']);
    expect(listed(hooksOfClass(Two))).toEqual(['will execute: shared', 'will execute: two']);
    expect(listed(hooksOfClass(Base))).toEqual(['will execute: shared']);
  });

  it('are two for a method with two hook decorators', () => {
    const { Audit } = load(
      compiler,
      `export class Audit { @ToolHook.Will('execute') @ToolHook.Did('execute') both() {} }`,
    );

    expect(listed(hooksOfClass(Audit)).sort()).toEqual(['did execute: both', 'will execute: both']);
  });

  it('include a getter, a field and a method another decorator wraps', () => {
    const { Audit } = load(
      compiler,
      `const wrap = (...args: any[]): any => {
        const method = typeof args[0] === 'function' ? args[0] : args[2].value;
        const wrapped = function (this: unknown, ...given: unknown[]) { return method.apply(this, given); };
        return typeof args[0] === 'function' ? wrapped : { ...args[2], value: wrapped };
      };
      const hook = ToolHook.Will('execute') as any;
      export class Audit {
        @hook get getter() { return () => 'getter'; }
        @hook field = () => 'field';
        @hook @wrap above() { return 'above'; }
        @wrap @hook below() { return 'below'; }
      }`,
    );
    const audit = new Audit();
    const records = normalizeHooksFromCls(audit);

    expect(records.map((record) => record.metadata.method).sort()).toEqual(['above', 'below', 'field', 'getter']);
    for (const { metadata } of records) {
      expect(metadata.target).toBe(audit);
      expect((audit[metadata.method] as () => string)()).toBe(metadata.method);
    }
  });

  it('name a symbol-named method by its symbol', () => {
    const { Audit } = load(
      compiler,
      `const check = Symbol('check');
      export class Audit { static readonly check = check; @ToolHook.Will('execute') [check]() {} }`,
    );
    const { check } = Audit as unknown as { check: symbol };
    const [record] = normalizeHooksFromCls(new Audit());

    expect(record.metadata).toMatchObject({ method: 'Symbol(check)', key: check });
    expect(record.provide).toBe(Audit.prototype[check]);
  });
});

it.each(FIXTURE_COMPILERS)('refuses a hook on a member that holds no function (%s)', (compiler) => {
  const { Value } = load(
    compiler,
    `const hook = ToolHook.Will('execute') as any;
    class Base { @hook check() {} }
    export class Value extends (Base as any) { check = 'none'; }`,
  );

  expect(() => normalizeHooksFromCls(new Value())).toThrow(
    /^The hook Value\.check \(will 'execute' of 'tools:call-tool'\) would never run: check is not a method/,
  );
});

it.each(FIXTURE_COMPILERS)(
  'refuses a step of a flow class that holds no function when it is to run (%s)',
  async (compiler) => {
    const { Steps } = load(
      compiler,
      `class Base { @(ToolHook.Around('execute') as any) check() {} }
    export class Steps extends (Base as any) { check = 'none'; }`,
    );
    const next = jest.fn();

    await expect(collectFlowHookMap(Steps)['aroundExecute'][0].method(new Steps(), next)).rejects.toThrow(
      /^The hook Steps\.check \(around 'execute' of 'tools:call-tool'\) would never run: check is not a method/,
    );
    expect(next).not.toHaveBeenCalled();
  },
);

it.each(FIXTURE_COMPILERS)(
  'runs a static step of a flow class on the class, where another decorator returns a function in its place (%s)',
  async (compiler) => {
    const { Steps, Child, Own } = load(
      compiler,
      `const replaced = (cls: any, _context?: unknown): any => {
        const make: any = function (...args: unknown[]) { return Reflect.construct(cls, args, make); };
        make.prototype = Object.create(cls.prototype, { constructor: { value: make } });
        return make;
      };
      @replaced export class Steps {
        static label() { return 'steps'; }
        @ToolHook.Will('execute') static check(this: any, ctx: any) { ctx.ran = this.label(); }
      }
      class Base {
        static label() { return 'base'; }
        @ToolHook.Will('execute') static check(this: any, ctx: any) { ctx.ran = this.label(); }
      }
      export class Child extends Base { static override label() { return 'child'; } }
      export class Own extends (Steps as any) {
        static label() { return 'own'; }
        static check(this: any, ctx: any) { ctx.ran = this.label(); }
      }`,
    );
    const ranBy = async (cls: Class) => {
      const flow = new cls();
      await collectFlowHookMap(cls)['willExecute'][0].method(flow);
      return flow['ran'];
    };

    expect(await ranBy(Steps)).toBe('steps');
    // As for each static method that is inherited, `this` is the class it is called on
    expect(await ranBy(Child)).toBe('child');
    expect(await ranBy(Own)).toBe('own');
  },
);

describe('a hook on a setter', () => {
  const SETTER = `const hook = ToolHook.Will('execute') as any;
    export class Setter { @hook set check(_value: unknown) {} }`;

  it.each(STANDARD_DECORATOR_COMPILERS)(
    'is refused where the class is defined, also beside a getter (%s)',
    (compiler) => {
      const besideGetter = SETTER.replace('@hook set', 'get check(): any { return () => undefined; } @hook set');

      for (const source of [SETTER, besideGetter]) {
        expect(() => load(compiler, source)).toThrow(
          `@will('execute') invalid metadata for "check": a setter returns no function to run: ` +
            'declare the hook on a method, or on the getter',
        );
      }
    },
  );

  it.each(LEGACY_DECORATOR_COMPILERS)('is refused where the class is registered (%s)', (compiler) => {
    const { Setter } = load(compiler, SETTER);

    for (const source of [new Setter(), Setter]) {
      expect(() => normalizeHooksFromCls(source)).toThrow(/^The hook Setter\.check .* would never run/);
    }
  });
});

it('gives a class compiled by one compiler the hooks of a base class compiled by another', () => {
  const { Base } = load(
    'tsc with experimentalDecorators',
    `export class Base { @ToolHook.Will('execute') first() {} }`,
  );
  const { Audit } = loadFixture<Record<string, Class>>(
    'esbuild',
    `import { Base } from './base';
    import { ToolHook } from '@frontmcp/sdk';
    export class Audit extends Base { @ToolHook.Will('execute') second() {} }`,
    { './base': { Base }, '@frontmcp/sdk': sdk },
  );

  expect(listed(hooksOfClass(Audit))).toEqual(['will execute: first', 'will execute: second']);
});

it.each(STANDARD_DECORATOR_COMPILERS)('warns about a hook on a #private method (%s)', (compiler) => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const { Audit } = load(compiler, `export class Audit { @ToolHook.Will('execute') #check() {} }`);

    expect(hooksOfClass(Audit)).toEqual([]);
    expect(warn.mock.calls.flat().join('\n')).toContain("will('execute') on #check never runs");
  } finally {
    warn.mockRestore();
  }
});

describe('a compiler that gives a decorator no metadata object', () => {
  const context = { static: false, private: false };
  const hook = sdk.ToolHook.Will('execute') as unknown as (value: unknown, context: object) => void;

  it('has the hooks on its methods, getters and accessors', () => {
    class Audit {
      method() {}
      get getter() {
        return () => undefined;
      }
      get accessor() {
        return () => undefined;
      }
    }
    const getterOf = (name: string) => Object.getOwnPropertyDescriptor(Audit.prototype, name)?.get;
    hook(Audit.prototype.method, { ...context, kind: 'method', name: 'method' });
    hook(getterOf('getter'), { ...context, kind: 'getter', name: 'getter' });
    hook({ get: getterOf('accessor') }, { ...context, kind: 'accessor', name: 'accessor' });

    expect(hooksOfClass(Audit).map(({ method }) => method)).toEqual(['method', 'getter', 'accessor']);
  });

  it('is told to declare the hook on a method where the decorator is on a field', () => {
    expect(() => hook(undefined, { ...context, kind: 'field', name: 'check' })).toThrow(
      `@will('execute') invalid metadata for "check": the compiler gives a field decorator no class metadata: ` +
        'declare the hook on a method',
    );
  });
});
