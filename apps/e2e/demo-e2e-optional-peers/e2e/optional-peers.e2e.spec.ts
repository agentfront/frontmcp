// croner and vectoriadb are optional peers of @frontmcp/sdk (#1646), and @modelcontextprotocol/client of
// @frontmcp/protocol (#1623): a server without them fails where it needs one, naming the package to install.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import * as ts from 'typescript';

const fixtureDir = path.join(__dirname, '..', 'fixture');

function run(fixture: string, hiddenPackages: string[], env: Record<string, string> = {}, args: string[] = []): string {
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(fixtureDir, 'hide-packages.mjs'), path.join(fixtureDir, fixture), ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, FRONTMCP_HIDDEN_PACKAGES: hiddenPackages.join(','), ...env },
      timeout: 30_000,
    },
  );
  return result.stdout;
}

describe('optional peers of @frontmcp/sdk', () => {
  it('runs a cron duty with croner installed', () => {
    expect(run('cron-duty.cjs', [])).toContain('started');
  });

  it('names croner when a cron duty starts without it', () => {
    expect(run('cron-duty.cjs', ['croner'])).toContain(
      'A cron schedule needs the croner package: install it with npm i croner',
    );
  });

  it('searches skills with vectoriadb installed', () => {
    expect(run('skill-search.cjs', [])).toContain('found: deploy-app');
  });

  it('names vectoriadb when a client searches skills without it', () => {
    expect(run('skill-search.cjs', ['vectoriadb'])).toContain(
      'refused: MCP error -32603: Skill search needs the vectoriadb package: install it with npm i vectoriadb',
    );
  });
});

// @modelcontextprotocol/client is an optional peer of @frontmcp/protocol (BC2-163): only connecting needs it
describe.each(['mcp-client.cjs', 'mcp-client.mjs'])('the MCP client, %s', (fixture) => {
  const client = '@modelcontextprotocol/client';

  it('serves a tool call without the client', () => {
    expect(run(fixture, [client])).toContain('called: 5');
  });

  it('connects with the client installed', () => {
    expect(run(fixture, [], {}, ['connect'])).toContain('called: 5');
  });

  it('names the client package when connect() runs without it', () => {
    expect(run(fixture, [client], {}, ['connect'])).toContain(
      'needs the @modelcontextprotocol/client package: install it with npm i @modelcontextprotocol/client',
    );
  });
});

describe('a production server started with only the Vercel KV variables (BC2-052)', () => {
  const production = { NODE_ENV: 'production', KV_REST_API_URL: 'https://kv.example.invalid', KV_REST_API_TOKEN: 't' };

  it('refuses to keep the approvals its 1.x store held in process memory', () => {
    expect(run('vercel-kv-variables.cjs', [], production)).toContain(
      'failed: VercelKvRemovedError: Detecting Vercel KV from KV_REST_API_URL and KV_REST_API_TOKEN is removed (BC2-052)',
    );
  });

  it('starts without them', () => {
    expect(
      run('vercel-kv-variables.cjs', [], { NODE_ENV: 'production', KV_REST_API_URL: '', KV_REST_API_TOKEN: '' }),
    ).toBe('started\n');
  });
});

// The declarations of @frontmcp/sdk, @frontmcp/edge and @frontmcp/storage-sqlite resolve without their optional peers
// (#1623, #1959): a project that type-checks its dependencies (skipLibCheck: false, the TypeScript default) needs none
// of the optional peers of the packages they install, under nodenext and bundler resolution. The built declarations
// are checked, with those packages resolving as not installed.
const RESOLUTIONS = {
  nodenext: { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext },
  bundler: { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler },
};

/** The optional peers of `root` and of the packages it installs, but those another of them requires. */
function optionalPeersOf(root: string): string[] {
  const optional = new Set<string>();
  const required = new Set<string>();
  const visit = (name: string): void => {
    if (required.has(name)) return;
    required.add(name);
    const pkg = JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    for (const dependency of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
      if (pkg.peerDependenciesMeta?.[dependency]?.optional) optional.add(dependency);
      else if (dependency.startsWith('@frontmcp/')) visit(dependency);
      else required.add(dependency);
    }
  };
  visit(root);
  return [...optional].filter((name) => !required.has(name));
}

describe.each(Object.keys(RESOLUTIONS) as Array<keyof typeof RESOLUTIONS>)(
  'the declarations without the optional peers, skipLibCheck: false, %s resolution',
  (resolution) => {
    function typeErrors(fixture: string, roots: string[]): string[] {
      const optionalPeers = roots.flatMap(optionalPeersOf);
      const options: ts.CompilerOptions = {
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        ...RESOLUTIONS[resolution],
        types: ['node'],
      };
      const host = ts.createCompilerHost(options);
      const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), (name) => name, options);
      const notInstalled = (specifier: string) =>
        optionalPeers.some((name) => specifier === name || specifier.startsWith(`${name}/`));
      host.resolveModuleNameLiterals = (literals, containingFile, redirectedReference, compilerOptions, sourceFile) =>
        literals.map((literal) =>
          notInstalled(literal.text)
            ? { resolvedModule: undefined }
            : ts.resolveModuleName(
                literal.text,
                containingFile,
                compilerOptions,
                host,
                cache,
                redirectedReference,
                ts.getModeForUsageLocation(sourceFile, literal, compilerOptions),
              ),
        );
      const program = ts.createProgram([path.join(fixtureDir, 'types', fixture)], options, host);
      return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
        const file = diagnostic.file ? path.relative(process.cwd(), diagnostic.file.fileName) : '';
        return `${file}: TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`;
      });
    }

    it('leaves out ioredis, vectoriadb, the MCP client and the skilled-OpenAPI plugin', () => {
      expect(['@frontmcp/sdk', '@frontmcp/edge'].flatMap(optionalPeersOf)).toEqual(
        expect.arrayContaining([
          'ioredis',
          'vectoriadb',
          '@modelcontextprotocol/client',
          '@frontmcp/plugin-skilled-openapi',
        ]),
      );
    });

    it('type-checks a project of the SDK and edge', () => {
      expect(typeErrors('consumer.ts', ['@frontmcp/sdk', '@frontmcp/edge'])).toEqual([]);
    });

    it('type-checks a project of @frontmcp/storage-sqlite without better-sqlite3', () => {
      expect(typeErrors('sqlite-consumer.ts', ['@frontmcp/storage-sqlite'])).toEqual([]);
    });

    it('fails code that imports the MCP client itself, naming the package', () => {
      expect(typeErrors('client-subpath.ts', ['@frontmcp/sdk'])).toContainEqual(
        expect.stringContaining("TS2307 Cannot find module '@modelcontextprotocol/client'"),
      );
    });
  },
);
