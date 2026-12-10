// croner and vectoriadb are optional peers of @frontmcp/sdk (#1646), and @modelcontextprotocol/client of
// @frontmcp/protocol (#1623): a server without them fails where it needs one, naming the package to install.
import { spawnSync } from 'node:child_process';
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

// The declarations of @frontmcp/sdk and @frontmcp/edge resolve without their optional peers (#1623): a project that
// type-checks its dependencies (skipLibCheck: false, the TypeScript default) needs neither the MCP client nor the
// skilled-OpenAPI plugin installed. The built declarations are checked, with those packages resolving as not installed.
describe('the declarations without the optional peers, skipLibCheck: false', () => {
  const optionalPeers = ['@modelcontextprotocol/client', '@frontmcp/plugin-skilled-openapi'];

  function typeErrors(fixture: string): string[] {
    const options: ts.CompilerOptions = {
      strict: true,
      skipLibCheck: false,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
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

  it('type-checks a project of the SDK and edge', () => {
    expect(typeErrors('consumer.ts')).toEqual([]);
  });

  it('fails code that imports the MCP client itself, naming the package', () => {
    expect(typeErrors('client-subpath.ts')).toContainEqual(
      expect.stringContaining("TS2307 Cannot find module '@modelcontextprotocol/client'"),
    );
  });
});
