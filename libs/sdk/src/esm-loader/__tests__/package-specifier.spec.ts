import { EsmInvalidSpecifierError } from '../../errors/esm.errors';
import {
  applyImportMap,
  buildEsmShUrl,
  defaultEsmNamespace,
  ESM_SH_BASE_URL,
  importMapPackages,
  isPackageSpecifier,
  parsePackageSpecifier,
} from '../package-specifier';

describe('parsePackageSpecifier', () => {
  it('should parse a scoped package with version range', () => {
    const result = parsePackageSpecifier('@acme/mcp-tools@^1.0.0');
    expect(result).toEqual({
      scope: '@acme',
      name: 'mcp-tools',
      fullName: '@acme/mcp-tools',
      range: '^1.0.0',
      raw: '@acme/mcp-tools@^1.0.0',
    });
  });

  it('should parse an unscoped package with version', () => {
    const result = parsePackageSpecifier('my-tools@2.3.4');
    expect(result).toEqual({
      scope: undefined,
      name: 'my-tools',
      fullName: 'my-tools',
      range: '2.3.4',
      raw: 'my-tools@2.3.4',
    });
  });

  it('should default range to latest when not specified', () => {
    const result = parsePackageSpecifier('my-tools');
    expect(result.range).toBe('latest');
    expect(result.fullName).toBe('my-tools');
  });

  it('should default range to latest for scoped packages', () => {
    const result = parsePackageSpecifier('@acme/tools');
    expect(result.range).toBe('latest');
    expect(result.scope).toBe('@acme');
    expect(result.fullName).toBe('@acme/tools');
  });

  it('should handle tilde ranges', () => {
    const result = parsePackageSpecifier('pkg@~1.2.3');
    expect(result.range).toBe('~1.2.3');
  });

  it('should handle exact versions', () => {
    const result = parsePackageSpecifier('pkg@1.2.3');
    expect(result.range).toBe('1.2.3');
  });

  it('should handle dist tags', () => {
    const result = parsePackageSpecifier('pkg@latest');
    expect(result.range).toBe('latest');
  });

  it('should handle next tag', () => {
    const result = parsePackageSpecifier('pkg@next');
    expect(result.range).toBe('next');
  });

  it('should trim whitespace', () => {
    const result = parsePackageSpecifier('  pkg@1.0.0  ');
    expect(result.name).toBe('pkg');
    expect(result.range).toBe('1.0.0');
  });

  it('should throw for empty string', () => {
    expect(() => parsePackageSpecifier('')).toThrow('cannot be empty');
  });

  it('should throw for whitespace-only string', () => {
    expect(() => parsePackageSpecifier('   ')).toThrow('cannot be empty');
  });

  it('should throw for invalid specifiers', () => {
    expect(() => parsePackageSpecifier('INVALID/BAD NAME')).toThrow('Invalid package specifier');
    expect(() => parsePackageSpecifier('INVALID/BAD NAME')).toThrow(EsmInvalidSpecifierError);
  });
});

describe('defaultEsmNamespace', () => {
  it('drops the scope', () => {
    expect(defaultEsmNamespace(parsePackageSpecifier('@acme/status-tools@^1'))).toBe('status-tools');
    expect(defaultEsmNamespace(parsePackageSpecifier('status-tools'))).toBe('status-tools');
  });

  it('keeps only the MCP tool-name characters', () => {
    expect(defaultEsmNamespace(parsePackageSpecifier('@acme/a~b.c_d-e'))).toBe('a-b.c_d-e');
    expect(defaultEsmNamespace(parsePackageSpecifier('~tools~'))).toBe('tools');
  });

  it('never returns an empty namespace', () => {
    expect(defaultEsmNamespace({ name: '~', fullName: '@acme/~' })).toBe('acme');
    expect(defaultEsmNamespace({ name: '~', fullName: '~' })).toBe('esm');
  });
});

describe('isPackageSpecifier', () => {
  it('should return true for valid package specifiers', () => {
    expect(isPackageSpecifier('@acme/tools@^1.0.0')).toBe(true);
    expect(isPackageSpecifier('my-tools')).toBe(true);
    expect(isPackageSpecifier('my-tools@latest')).toBe(true);
  });

  it('should return false for non-package strings', () => {
    expect(isPackageSpecifier('')).toBe(false);
    expect(isPackageSpecifier('INVALID/BAD NAME')).toBe(false);
  });
});

describe('buildEsmShUrl', () => {
  it('should build a bundled URL with resolved version', () => {
    const spec = parsePackageSpecifier('@acme/tools@^1.0.0');
    const url = buildEsmShUrl(spec, '1.2.3');
    expect(url).toBe('https://esm.sh/@acme/tools@1.2.3?bundle');
  });

  it('should use range when no resolved version provided', () => {
    const spec = parsePackageSpecifier('my-tools@^2.0.0');
    const url = buildEsmShUrl(spec);
    expect(url).toBe('https://esm.sh/my-tools@^2.0.0?bundle');
  });

  it('should support custom base URL', () => {
    const spec = parsePackageSpecifier('pkg@1.0.0');
    const url = buildEsmShUrl(spec, '1.0.0', { baseUrl: 'https://custom-cdn.com' });
    expect(url).toBe('https://custom-cdn.com/pkg@1.0.0?bundle');
  });

  it('should omit bundle param when bundle=false', () => {
    const spec = parsePackageSpecifier('pkg@1.0.0');
    const url = buildEsmShUrl(spec, '1.0.0', { bundle: false });
    expect(url).toBe(`${ESM_SH_BASE_URL}/pkg@1.0.0`);
  });
});

describe('import maps (#766)', () => {
  it('marks the remapped packages external in the esm.sh URL', () => {
    const url = buildEsmShUrl(parsePackageSpecifier('@acme/tools@1.0.0'), '1.0.0', {
      external: importMapPackages({ zod: 'https://cdn.example.com/zod.mjs', 'lodash/': 'file:///vendor/lodash/' }),
    });

    expect(url).toBe('https://esm.sh/@acme/tools@1.0.0?bundle&external=lodash,zod');
  });

  it('rewrites exact and prefix specifiers of static and dynamic imports', () => {
    const bundle = [
      'import{z}from"zod";',
      "import chunk from 'lodash/chunk';",
      'export*from"zod/v4";',
      'const lazy=import("zod");',
      'import"left-alone";',
    ].join('\n');

    const rewritten = applyImportMap(bundle, {
      zod: 'https://cdn.example.com/zod.mjs',
      'lodash/': 'file:///vendor/lodash/',
    });

    expect(rewritten).toBe(
      [
        'import{z}from"https://cdn.example.com/zod.mjs";',
        "import chunk from 'file:///vendor/lodash/chunk';",
        'export*from"zod/v4";',
        'const lazy=import("https://cdn.example.com/zod.mjs");',
        'import"left-alone";',
      ].join('\n'),
    );
  });

  it('leaves a bundle alone without an import map', () => {
    expect(applyImportMap('import{z}from"zod";', {})).toBe('import{z}from"zod";');
  });

  it('picks the longest matching prefix key, whatever order the map lists them in', () => {
    const rewritten = applyImportMap('import map from "lodash/fp/map";', {
      'lodash/': 'file:///general/',
      'lodash/fp/': 'file:///fp/',
    });

    expect(rewritten).toBe('import map from "file:///fp/map";');
  });

  it('rewrites nothing inside strings, comments, template literals and regex literals', () => {
    const bundle = [
      'export const help = \'import "zod"\';',
      '// import x from "zod"',
      '/* const y = import("zod") */',
      'const docs = `from "zod" ${"import(\\"zod\\")"} and import("zod")`;',
      'const pattern = /from "zod"/g;',
      'const ratio = a / b; import"zod";',
    ].join('\n');

    const rewritten = applyImportMap(bundle, { zod: 'https://cdn.example.com/zod.mjs' });

    expect(rewritten).toBe(bundle.replace('import"zod";', 'import"https://cdn.example.com/zod.mjs";'));
  });

  it('rewrites an import inside a template interpolation, which is code', () => {
    const rewritten = applyImportMap('const m = `${await import("zod")}`;', { zod: 'https://cdn.example.com/zod.mjs' });

    expect(rewritten).toBe('const m = `${await import("https://cdn.example.com/zod.mjs")}`;');
  });

  it('leaves a method named import or from alone', () => {
    const bundle = 'loader.import("zod"); Array.from("zod");';

    expect(applyImportMap(bundle, { zod: 'https://cdn.example.com/zod.mjs' })).toBe(bundle);
  });

  it('leaves a variable or property named from alone', () => {
    const bundle = [
      'const from = "zod";',
      'const options = {from:"zod"};',
      'let from\n"zod"',
      'run(); from\n"zod"',
    ].join('\n');

    expect(applyImportMap(bundle, { zod: 'https://cdn.example.com/zod.mjs' })).toBe(bundle);
  });

  it('rewrites every import and export clause form that ends in from', () => {
    const bundle = [
      'export * from "zod";',
      'export * as ns from "zod";',
      'export { a as b } from "zod";',
      'import x from "zod";',
      'import x, { y } from "zod";',
      'import x, * as all from "zod";',
      'import from from "zod";',
    ].join('\n');

    const rewritten = applyImportMap(bundle, { zod: 'https://cdn.example.com/zod.mjs' });

    expect(rewritten).toBe(bundle.replaceAll('"zod"', '"https://cdn.example.com/zod.mjs"'));
  });
});
