// The MCP SDK vendor step builds the SDK's module-level protocol schemas on first use (#948)
import * as vm from 'node:vm';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { mcpSdkImports, onFirstReadSource, withDeferredValues } = require('../../esbuild.mcp-sdk.js') as {
  mcpSdkImports: import('esbuild').Plugin;
  onFirstReadSource: (load: string) => string;
  withDeferredValues: (
    source: string,
    deferred: { schemas?: string[]; values?: string[]; builders?: string[]; schemaReaders?: boolean },
  ) => string;
};

const MODULE = [
  'let reads = 0;',
  'const Shape = { get shape() { reads++; return { a: 1, b: 2 }; } };',
  'const ROOT_KEYS = new Set(["$schema", ...Object.keys(Shape.shape)]);',
  'const BY_TYPE = {',
  '\tstring: new Set(["format", "a;b"]),',
  '\tnumber: new Set(Object.keys(Shape.shape))',
  '};',
  'function allowed(type, key) { return ROOT_KEYS.has(key) || (Object.hasOwn(BY_TYPE, type) && BY_TYPE[type].has(key)); }',
  'const Discovery = zod.object({',
  '\t...Shape.shape',
  '});',
  'exports.allowed = allowed; exports.Discovery = Discovery; exports.reads = () => reads;',
].join('\n');

function load(source: string) {
  const exports: Record<string, unknown> = {};
  const zod = { object: (shape: object) => ({ shape }) };
  const lazy = (build: () => unknown) => ({ build });
  const require = () => ({ __frontmcpDeferredSchema: lazy });
  vm.runInNewContext(source, { exports, zod, require, Object, Set });
  return exports as { allowed: (type: string, key: string) => boolean; Discovery: unknown; reads: () => number };
}

describe('withDeferredValues', () => {
  it('reads nothing when the module loads, and answers as the module does', () => {
    const original = load(MODULE);
    const deferred = load(withDeferredValues(MODULE, { schemas: ['Discovery'], values: ['ROOT_KEYS', 'BY_TYPE'] }));

    expect(original.reads()).toBe(3);
    expect(deferred.reads()).toBe(0);
    for (const [type, key] of [
      ['string', 'a;b'],
      ['number', 'b'],
      ['string', '$schema'],
      ['boolean', 'x'],
      ['string', 'pattern'],
    ]) {
      expect(deferred.allowed(type, key)).toBe(original.allowed(type, key));
    }
    expect(deferred.reads()).toBe(2);
    expect((deferred.Discovery as { build: () => unknown }).build()).toEqual(original.Discovery);
  });

  it('fails the build when the SDK no longer declares a value it defers', () => {
    expect(() => withDeferredValues(MODULE, { values: ['GONE'] })).toThrow(/no longer declares GONE/);
  });

  it('fails the build when a deferred value is never read', () => {
    expect(() => withDeferredValues('const UNUSED = 1;\nexports.x = 2;', { values: ['UNUSED'] })).toThrow(/never read/);
  });
});

describe('withDeferredValues: builders and schemaReaders', () => {
  // As @modelcontextprotocol/core 2.6.0 writes them: functions that replace a method of the schema they return, and
  // schemas whose initializer calls a method lazy-zod answers by building the schema
  const SCHEMAS = [
    'function limitIssues(schema) {',
    '\tschema._zod.run = () => "limited";',
    '\treturn schema;',
    '}',
    'function arrayOf(item) {',
    '\treturn limitIssues(zod.array(item));',
    '}',
    'const NumberSchema = zod.any().meta({ type: "number" });',
    'const ObjectSchema = zod.any().overwrite((value) => value);',
    'const SpreadSchema = zod.array({ ...NumberSchema.shape });',
    'const NamesSchema = arrayOf("name");',
    'const PlainSchema = zod.array("plain");',
    'exports.schemas = { NumberSchema, ObjectSchema, SpreadSchema, NamesSchema, PlainSchema };',
  ].join('\n');

  function loadSchemas(source: string) {
    const reads: string[] = [];
    const schema = (kind: string) => {
      const internals: { run?: () => string } = {};
      const read = (name: string) => reads.push(`${kind}.${name}`);
      return {
        get _zod() {
          read('_zod');
          return internals;
        },
        get shape() {
          read('shape');
          return {};
        },
        meta() {
          read('meta');
          return this;
        },
        overwrite() {
          read('overwrite');
          return this;
        },
      };
    };
    const exports = {} as { schemas: Record<string, unknown> };
    const deferred = (build: () => unknown) => ({ build });
    vm.runInNewContext(source, {
      exports,
      zod: { any: () => schema('any'), array: () => schema('array') },
      require: () => ({ __frontmcpDeferredSchema: deferred }),
    });
    return { reads, schemas: exports.schemas };
  }

  it('build no schema when the module loads, and a builder changes its schema when it is built', () => {
    const original = loadSchemas(SCHEMAS);
    const deferred = loadSchemas(withDeferredValues(SCHEMAS, { builders: ['limitIssues'], schemaReaders: true }));

    expect(original.reads).toEqual(['any.meta', 'any.overwrite', 'any.shape', 'array._zod']);
    expect(deferred.reads).toEqual([]);
    const { NamesSchema, ObjectSchema, PlainSchema } = deferred.schemas as Record<string, { build?: () => unknown }>;
    expect(PlainSchema.build).toBeUndefined();
    expect(ObjectSchema.build).toBeDefined();
    const built = NamesSchema.build?.() as { _zod: { run: () => string } };
    expect(built._zod.run()).toBe('limited');
  });

  it('fails the build when the SDK no longer declares a builder it defers', () => {
    expect(() => withDeferredValues(SCHEMAS, { builders: ['countIssues'] })).toThrow(
      /no longer declares countIssues\(\)/,
    );
  });

  it('fails the build when no schema of the module reads another one', () => {
    expect(() => withDeferredValues('const PlainSchema = zod.string();', { schemaReaders: true })).toThrow(
      /drop schemaReaders/,
    );
  });
});

describe('onFirstReadSource', () => {
  it('requires the dependency the first time one of its exports is read, and once', () => {
    const module = { exports: {} as Record<string, unknown> };
    const require = jest.fn(() => ({ trace: 'trace-api', context: 'context-api' }));
    vm.runInNewContext(onFirstReadSource('require("@opentelemetry/api")'), { module, require, Proxy });

    expect(require).not.toHaveBeenCalled();
    expect(module.exports['trace']).toBe('trace-api');
    expect(module.exports['context']).toBe('context-api');
    expect(require).toHaveBeenCalledTimes(1);
    expect(require).toHaveBeenCalledWith('@opentelemetry/api');
  });
});

describe('mcpSdkImports', () => {
  async function buildWithImports(entry: string): Promise<string> {
    const { build } = await import('esbuild');
    const result = await build({
      entryPoints: [require.resolve(entry)],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
      logLevel: 'silent',
      plugins: [mcpSdkImports],
    });
    return result.outputFiles[0].text;
  }

  it('points the require variant of the Node transport at the node bundle, and the MCP SDK at its bundles', async () => {
    const output = await buildWithImports('../lazy-mcp-streamable-http');

    expect(output).toContain('require("#mcp-sdk/node")');
    expect(output).toContain('require("#mcp-sdk/server")');
    expect(output).not.toContain('NodeHeaders');
  });

  it('bundles the Node transport into the eager module, which loads no SDK bundle of its own', async () => {
    const output = await buildWithImports('../node-mcp-streamable-http');

    expect(output).toContain('NodeHeaders');
    expect(output).not.toContain('#mcp-sdk/node');
  });
});
