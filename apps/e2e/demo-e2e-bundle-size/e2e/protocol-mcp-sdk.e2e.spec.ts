/**
 * A CommonJS process runs the MCP SDK from @frontmcp/protocol's own bundles (dist/mcp), which are ASCII and load Ajv
 * only for a server or client built without a JSON Schema validator (#948).
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-webmcp`.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { workspaceRoot } from './helpers/browser-bundle';

const MCP_SDK_BUNDLES = resolve(workspaceRoot, 'libs/protocol/dist/mcp');

function run(lines: string[]): Record<string, unknown> {
  const script = [
    `const loaded = (pattern) => Object.keys(require.cache).filter((file) => pattern.test(file)).map((file) => require('node:path').basename(file)).sort();`,
    ...lines,
  ].join('\n');
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: workspaceRoot, encoding: 'utf8' }));
}

describe("@frontmcp/protocol's MCP SDK bundles", () => {
  it('are ASCII, so V8 keeps their source one byte per character', () => {
    const bundles = readdirSync(MCP_SDK_BUNDLES).filter((file) => file.endsWith('.js'));

    expect(bundles.sort()).toEqual(['client.js', 'core.js', 'node.js', 'server-ajv.js', 'server.js', 'web.js']);
    for (const bundle of bundles) {
      expect(readFileSync(join(MCP_SDK_BUNDLES, bundle), 'latin1')).not.toMatch(/[^\x00-\x7f]/);
    }
  });

  it("keep one copy of the interop helpers in the server bundle, so the SDK's are the ones rewritten in place", () => {
    const server = readFileSync(join(MCP_SDK_BUNDLES, 'server.js'), 'latin1').replace(/\\?\n/g, '');

    expect(server.match(/var __toESM\d*=/g)).toEqual(['var __toESM=']);
    expect(server).toContain('var __esmViews=new WeakMap;');
  });

  it('serve the server under require(), without Ajv or the SDK packages', () => {
    const result = run([
      `const protocol = require('@frontmcp/protocol');`,
      `const atLoad = { bundles: loaded(/[\\\\/]protocol[\\\\/]dist[\\\\/]mcp[\\\\/]/), packages: loaded(/node_modules[\\\\/]@modelcontextprotocol[\\\\/]/) };`,
      `new protocol.McpServer({ name: 'bundled', version: '1.0.0' }, { capabilities: {}, jsonSchemaValidator: { getValidator: () => () => ({ valid: true }) } });`,
      `const withValidator = loaded(/server-ajv\\.js$/);`,
      `new protocol.McpServer({ name: 'bundled', version: '1.0.0' }, { capabilities: {} });`,
      `const zod = { bundled: loaded(/[\\\\/]lazy-zod[\\\\/]dist[\\\\/]zod\\.js$/), packageFiles: loaded(/[\\\\/]node_modules[\\\\/]zod[\\\\/]/).length };`,
      `process.stdout.write(JSON.stringify({ atLoad, withValidator, withoutValidator: loaded(/server-ajv\\.js$/), zod }));`,
    ]);

    expect(result).toEqual({
      atLoad: { bundles: ['core.js', 'server.js', 'web.js'], packages: [] },
      withValidator: [],
      withoutValidator: ['server-ajv.js'],
      zod: { bundled: ['zod.js'], packageFiles: 0 },
    });
  });

  it('load @opentelemetry/api only for a server built with openTelemetry: true, which still answers', () => {
    const result = run([
      `const protocol = require('@frontmcp/protocol');`,
      `const { Client } = require('@frontmcp/protocol/client');`,
      `const otel = () => loaded(/[\\\\/]@opentelemetry[\\\\/]api[\\\\/]/).length > 0;`,
      `const validator = { getValidator: () => (value) => ({ valid: true, data: value }) };`,
      `async function listTools(openTelemetry) {`,
      `  const server = new protocol.McpServer({ name: 'otel', version: '1.0.0' }, { capabilities: { tools: {} }, openTelemetry, jsonSchemaValidator: validator });`,
      `  server.setRequestHandler('tools/list', async () => ({ tools: [] }));`,
      `  const [clientSide, serverSide] = protocol.InMemoryTransport.createLinkedPair();`,
      `  await server.connect(serverSide);`,
      `  const client = new Client({ name: 'c', version: '1' }, { jsonSchemaValidator: validator });`,
      `  await client.connect(clientSide);`,
      `  const { tools } = await client.listTools();`,
      `  await client.close();`,
      `  return tools.length;`,
      `}`,
      `(async () => {`,
      `  const off = { tools: await listTools(false), otel: otel() };`,
      `  const on = { tools: await listTools(true), otel: otel() };`,
      `  process.stdout.write(JSON.stringify({ off, on }));`,
      `})();`,
    ]);

    expect(result).toEqual({ off: { tools: 0, otel: false }, on: { tools: 0, otel: true } });
  });

  it('build the SDK validator the first time FrontMCP builds one, and it checks values', () => {
    const result = run([
      `const { AjvJsonSchemaValidator } = require('@frontmcp/protocol');`,
      `const before = loaded(/server-ajv\\.js$/);`,
      `const validate = new AjvJsonSchemaValidator().getValidator({ type: 'object', properties: { a: { type: 'number' } }, required: ['a'] });`,
      `process.stdout.write(JSON.stringify({ before, after: loaded(/server-ajv\\.js$/), ok: validate({ a: 1 }).valid, refused: validate({ a: 'one' }).valid }));`,
    ]);

    expect(result).toEqual({ before: [], after: ['server-ajv.js'], ok: true, refused: false });
  });

  it('build the protocol schemas with lazy factories, and they parse as the SDK defines them (#948)', () => {
    const result = run([
      `const protocol = require('@frontmcp/protocol');`,
      `const { isLazy } = require('@frontmcp/lazy-zod');`,
      `const call = protocol.CallToolRequestSchema;`,
      `const valid = call.safeParse({ method: 'tools/call', params: { name: 'add', arguments: { a: 1 } } });`,
      `const invalid = call.safeParse({ method: 'tools/call', params: {} });`,
      `const shapeMethod = call.shape.method.value;`,
      `process.stdout.write(JSON.stringify({ lazy: isLazy(call), valid: valid.success, invalidPath: invalid.error.issues[0].path, shapeMethod }));`,
    ]);

    expect(result).toEqual({ lazy: true, valid: true, invalidPath: ['params', 'name'], shapeMethod: 'tools/call' });
  });

  it('build no protocol schema when they load, and the OpenID discovery schema parses as the SDK package’s (#948)', () => {
    const result = run([
      `let built = 0;`,
      `const Module = require('node:module');`,
      `const compile = Module.prototype._compile;`,
      `Module.prototype._compile = function (code, file) {`,
      `  if (file.endsWith('lazy-zod/dist/zod.js')) code = code.replace('function init(inst,def){if(!inst._zod){', 'function init(inst,def){if(!inst._zod){globalThis.__built = (globalThis.__built || 0) + 1;');`,
      `  return compile.call(this, code, file);`,
      `};`,
      `require('./libs/protocol/dist/mcp/server.js');`,
      `const core = require('./libs/protocol/dist/mcp/core.js');`,
      `const atLoad = globalThis.__built || 0;`,
      `const upstream = require('@modelcontextprotocol/core/internal');`,
      `const discovery = { issuer: 'https://id.example.com', authorization_endpoint: 'https://id.example.com/a', token_endpoint: 'https://id.example.com/t', jwks_uri: 'https://id.example.com/j', response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'] };`,
      `const parsed = core.OpenIdProviderDiscoveryMetadataSchema.parse(discovery);`,
      `const refused = core.OpenIdProviderDiscoveryMetadataSchema.safeParse({ issuer: 1 }).error.issues;`,
      `process.stdout.write(JSON.stringify({ atLoad, same: JSON.stringify(parsed) === JSON.stringify(upstream.OpenIdProviderDiscoveryMetadataSchema.parse(discovery)), sameRefusal: JSON.stringify(refused) === JSON.stringify(upstream.OpenIdProviderDiscoveryMetadataSchema.safeParse({ issuer: 1 }).error.issues), keys: Object.keys(core.OpenIdProviderDiscoveryMetadataSchema.shape).length === Object.keys(upstream.OpenIdProviderDiscoveryMetadataSchema.shape).length }));`,
    ]);

    // The four built at load are z.iso.datetime() and z.coerce.number(), which internalZ leaves as zod's own
    expect(result).toEqual({ atLoad: 4, same: true, sameRefusal: true, keys: true });
  });

  it('cap the issues of a list at ten, as the SDK package’s schemas do', () => {
    const result = run([
      `const core = require('./libs/protocol/dist/mcp/core.js');`,
      `const upstream = require('@modelcontextprotocol/core/internal');`,
      `const refused = ({ ListToolsResultSchema }) => ListToolsResultSchema.safeParse({ tools: Array(20).fill({}) }).error.issues;`,
      `process.stdout.write(JSON.stringify({ issues: refused(core).length, same: JSON.stringify(refused(core)) === JSON.stringify(refused(upstream)) }));`,
    ]);

    expect(result).toEqual({ issues: 10, same: true });
  });

  it('serve the client from its own bundle, and its stdio transport loads cross-spawn when first read', () => {
    const result = run([
      `const client = require('@frontmcp/protocol/client');`,
      `void client.Client;`,
      `const withClient = { bundles: loaded(/[\\\\/]protocol[\\\\/]dist[\\\\/]mcp[\\\\/]/), crossSpawn: loaded(/[\\\\/]cross-spawn[\\\\/]index\\.js$/) };`,
      `const isClass = typeof client.StdioClientTransport === 'function';`,
      `process.stdout.write(JSON.stringify({ withClient, isClass, crossSpawn: loaded(/[\\\\/]cross-spawn[\\\\/]index\\.js$/), packages: loaded(/node_modules[\\\\/]@modelcontextprotocol[\\\\/]/) }));`,
    ]);

    expect(result).toEqual({
      withClient: { bundles: ['client.js', 'core.js', 'server.js', 'web.js'], crossSpawn: [] },
      isClass: true,
      crossSpawn: ['index.js'],
      packages: [],
    });
  });
});
