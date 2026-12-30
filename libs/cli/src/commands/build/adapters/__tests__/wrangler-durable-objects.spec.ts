// file: libs/cli/src/commands/build/adapters/__tests__/wrangler-durable-objects.spec.ts

import { addDurableObjectBindings, readTables, WranglerBindingError } from '../wrangler-durable-objects';

const sessions = { binding: 'FRONTMCP_SESSIONS', className: 'FrontMcpSession' };

const managedKeys = ['name = "desk"', 'main = "dist/cloudflare/index.js"', ''].join('\n');

describe('readTables', () => {
  it.each([
    ['["limits"]', 'limits'],
    ["[ 'limits' ]", 'limits'],
    ['[ env . "prod" . limits ] # of production', 'env.prod.limits'],
    ['[[ "durable_objects" . bindings ]]', 'durable_objects.bindings'],
    ['["lim its"]', '"lim its"'],
    [`[env.'my "own" one'.limits]`, `env.'my "own" one'.limits`],
    ['["env.prod"]', '"env.prod"'],
  ])('reads the name of %s', (header, name) => {
    expect(readTables(`${header}\n`).tables.map((table) => table.name)).toEqual([name]);
  });

  it('reads a long header with quotes that nothing closes in no time', () => {
    const startedAt = performance.now();

    readTables(`[${`"a' `.repeat(50_000)}]\n`);

    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});

describe('addDurableObjectBindings', () => {
  it('returns the content unchanged when no Durable Object is wanted', () => {
    expect(addDurableObjectBindings(managedKeys, [])).toBe(managedKeys);
  });

  it('appends the binding and a migration that creates the class', () => {
    expect(addDurableObjectBindings(managedKeys, [sessions])).toBe(
      [
        'name = "desk"',
        'main = "dist/cloudflare/index.js"',
        '',
        '[[durable_objects.bindings]]',
        'name = "FRONTMCP_SESSIONS"',
        'class_name = "FrontMcpSession"',
        '',
        '[[migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["FrontMcpSession"]',
        '',
      ].join('\n'),
    );
  });

  it('keeps every existing section and picks the next free migration tag', () => {
    const existing = [
      '# desk worker',
      'name = "desk"',
      '',
      '[vars]',
      'NODE_ENV = "production"',
      '',
      '[[durable_objects.bindings]]',
      'name = "COUNTER"',
      'class_name = "Counter"',
      '',
      '[[migrations]]',
      'tag = "v1"',
      'new_classes = [',
      '  "Counter",',
      ']',
      '',
      '[[migrations]]',
      'tag = "v3"',
      'deleted_classes = ["Old"]',
      '',
    ].join('\n');

    const updated = addDurableObjectBindings(existing, [sessions]);

    expect(updated.startsWith(existing.trimEnd())).toBe(true);
    expect(updated.slice(existing.trimEnd().length)).toBe(
      [
        '',
        '',
        '[[durable_objects.bindings]]',
        'name = "FRONTMCP_SESSIONS"',
        'class_name = "FrontMcpSession"',
        '',
        '[[migrations]]',
        'tag = "v4"',
        'new_sqlite_classes = ["FrontMcpSession"]',
        '',
      ].join('\n'),
    );
  });

  it('changes nothing when the binding and its migration are already declared, so a rebuild is stable', () => {
    const once = addDurableObjectBindings(managedKeys, [sessions]);
    expect(addDurableObjectBindings(once, [sessions])).toBe(once);
  });

  it('accepts a class an earlier migration created with new_classes, as the edge docs show', () => {
    const existing = [
      managedKeys,
      '[[durable_objects.bindings]]',
      'name = "FRONTMCP_SESSIONS"',
      'class_name = "FrontMcpSession"',
      '',
      '[[migrations]]',
      'tag = "v1"',
      'new_classes = ["FrontMcpSession"]',
      '',
    ].join('\n');
    expect(addDurableObjectBindings(existing, [sessions])).toBe(existing);
  });

  it('adds only the migration when the binding is declared without one', () => {
    const existing = [managedKeys, '[[durable_objects.bindings]]', 'name = "FRONTMCP_SESSIONS"', 'class_name = "FrontMcpSession"'].join(
      '\n',
    );
    const updated = addDurableObjectBindings(existing, [sessions]);
    expect(updated.match(/\[\[durable_objects\.bindings\]\]/g)).toHaveLength(1);
    expect(updated).toContain('[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpSession"]\n');
  });

  it('keeps CRLF line endings', () => {
    const updated = addDurableObjectBindings('name = "desk"\r\n', [sessions]);
    expect(updated).toBe(
      'name = "desk"\r\n\r\n[[durable_objects.bindings]]\r\nname = "FRONTMCP_SESSIONS"\r\nclass_name = "FrontMcpSession"\r\n\r\n' +
        '[[migrations]]\r\ntag = "v1"\r\nnew_sqlite_classes = ["FrontMcpSession"]\r\n',
    );
  });

  it('refuses a binding of the same name that points at another class', () => {
    const existing = [managedKeys, '[[durable_objects.bindings]]', 'name = "FRONTMCP_SESSIONS"', 'class_name = "Other"'].join('\n');
    expect(() => addDurableObjectBindings(existing, [sessions])).toThrow(WranglerBindingError);
    expect(() => addDurableObjectBindings(existing, [sessions])).toThrow(
      /binding "FRONTMCP_SESSIONS" is already declared for class "Other"/,
    );
  });

  it('refuses a binding of the same name that points at another script', () => {
    const existing = [
      managedKeys,
      '[[durable_objects.bindings]]',
      'name = "FRONTMCP_SESSIONS"',
      'class_name = "FrontMcpSession"',
      'script_name = "other-worker"',
    ].join('\n');
    expect(() => addDurableObjectBindings(existing, [sessions])).toThrow(/of script "other-worker"/);
  });

  it.each([
    ['an inline durable_objects value', 'durable_objects = { bindings = [] }\n'],
    ['an inline migrations value', 'migrations = []\n'],
    ['a [durable_objects] table', '[durable_objects]\nbindings = []\n'],
  ])('refuses a file that declares %s, which it cannot extend', (_label, declaration) => {
    expect(() => addDurableObjectBindings(`${managedKeys}${declaration}`, [sessions])).toThrow(
      /cannot write the Durable Object binding into wrangler\.toml/,
    );
  });
});
