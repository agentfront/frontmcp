/**
 * The SDK's CommonJS build sets up the subsystems a server may never use the first time one of their exports is read,
 * and a public-mode server loads each of its OAuth flows with the first request that reaches it (#950).
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-webmcp`.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { workspaceRoot } from './helpers/browser-bundle';

type Step = { step: string; initialized: string[] };

const SUBSYSTEM_MODULE =
  /^libs\/sdk\/src\/((job|workflow|channel|remote-mcp|esm-loader|event-client|skill-client)\/|manifest\/(bundled|server)-files\.ts|background-run\/handed-over-run\.ts|clock\/server-clock\.ts|notification\/(session-messages|change-hub)\.ts|transport\/(event-stores\/|adapters\/(base-sse|sse|streamable-http)-transport\.ts))/;
// Helpers the startup path itself uses: the decorators parse `Tool.esm()` specifiers, the scope normalizes app entries
const STARTUP_HELPERS = [
  'libs/sdk/src/esm-loader/package-specifier.ts',
  'libs/sdk/src/esm-loader/module-specifiers.ts',
  'libs/sdk/src/job/job.utils.ts',
  'libs/sdk/src/channel/channel.utils.ts',
  'libs/sdk/src/channel/sources/completion-events.ts',
];
const OAUTH_FLOW_MODULE = /^libs\/sdk\/src\/auth\/flows\/oauth\.[a-z-]+\.flow\.ts$/;

function initializedModules(...steps: string[]): Step[] {
  const runner = resolve(__dirname, 'helpers', 'initialized-modules.cjs');
  return JSON.parse(
    execFileSync(process.execPath, [runner, resolve(workspaceRoot, 'libs/sdk/dist/index.js'), ...steps], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
}

describe('the subsystems of the SDK under require()', () => {
  it('are not set up when the SDK loads', () => {
    const [load] = initializedModules();

    expect(load.initialized.length).toBeGreaterThan(0);
    const subsystemModules = load.initialized.filter((source) => SUBSYSTEM_MODULE.test(source));
    expect(subsystemModules.filter((source) => !STARTUP_HELPERS.includes(source))).toEqual([]);
  });

  it.each([
    ['JobRegistry', 'libs/sdk/src/job/job.registry.ts'],
    ['WorkflowRegistry', 'libs/sdk/src/workflow/workflow.registry.ts'],
    ['ChannelRegistry', 'libs/sdk/src/channel/channel.registry.ts'],
    ['McpClientService', 'libs/sdk/src/remote-mcp/mcp-client.service.ts'],
    ['EsmModuleLoader', 'libs/sdk/src/esm-loader/esm-module-loader.ts'],
    ['RecreateableStreamableHTTPServerTransport', 'libs/sdk/src/transport/adapters/streamable-http-transport.ts'],
    ['SSEServerTransport', 'libs/sdk/src/transport/adapters/base-sse-transport.ts'],
    ['createEventStore', 'libs/sdk/src/transport/event-stores/event-store.factory.ts'],
    ['EventsClient', 'libs/sdk/src/event-client/events-client.ts'],
    ['SkillsExtensionClient', 'libs/sdk/src/skill-client/skills-client.ts'],
    ['registerBundledFiles', 'libs/sdk/src/manifest/bundled-files.ts'],
    ['handedOverWork', 'libs/sdk/src/background-run/handed-over-run.ts'],
    ['ServerClock', 'libs/sdk/src/clock/server-clock.ts'],
    ['SessionMessageSender', 'libs/sdk/src/notification/session-messages.ts'],
  ])('are set up when %s is read', (exportName, source) => {
    const [, read] = initializedModules(`read:${exportName}`);

    expect(read.initialized).toContain(source);
  });
});

describe('the cold chunks of the CommonJS build (#948)', () => {
  it('are read the first time a server needs one, not when the SDK loads', () => {
    const script = [
      `const { basename, dirname, join } = require('node:path');`,
      `const entry = ${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))};`,
      `const chunksDir = join(dirname(require.resolve(entry)), 'chunks');`,
      `const loadedChunks = () => Object.keys(require.cache).filter((file) => dirname(file) === chunksDir).map((file) => basename(file));`,
      `const sdk = require(entry);`,
      `const atLoad = loadedChunks();`,
      `void sdk.JobRegistry;`,
      `const afterJobs = loadedChunks();`,
      `void sdk.EventsClient;`,
      `process.stdout.write(JSON.stringify({ atLoad, afterRead: afterJobs, afterClient: loadedChunks() }));`,
    ].join('\n');
    const { atLoad, afterRead, afterClient } = JSON.parse(
      execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }),
    );

    expect(atLoad).toEqual([]);
    expect(afterRead).toContain('jobs.js');
    expect(afterRead).not.toContain('clients.js');
    expect(afterClient).toContain('clients.js');
  });

  it('keep the SSE transport and event stores out of chunks/http.js, in a chunk read on first use', () => {
    const script = [
      `const { basename, dirname, join } = require('node:path');`,
      `const entry = ${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))};`,
      `const chunksDir = join(dirname(require.resolve(entry)), 'chunks');`,
      `const loadedChunks = () => Object.keys(require.cache).filter((file) => dirname(file) === chunksDir).map((file) => basename(file));`,
      `const sdk = require(entry);`,
      `void sdk.FrontMcpInstance;`,
      `require(join(chunksDir, 'http.js'));`,
      `const withHttp = loadedChunks();`,
      `const store = new sdk.MemoryEventStore();`,
      `const sse = typeof sdk.RecreateableSSEServerTransport;`,
      `process.stdout.write(JSON.stringify({ withHttp, afterRead: loadedChunks(), store: typeof store.storeEvent, sse }));`,
    ].join('\n');
    const { withHttp, afterRead, store, sse } = JSON.parse(
      execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }),
    );

    expect(withHttp).toContain('http.js');
    expect(withHttp).not.toContain('http-extras.js');
    expect(afterRead).toContain('http-extras.js');
    expect({ store, sse }).toEqual({ store: 'function', sse: 'function' });
  });
});

describe('@frontmcp/auth under require() (#948)', () => {
  it('loads with the first name the SDK reads that @frontmcp/auth/schemas does not have', async () => {
    const script = [
      `const sdk = require(${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))});`,
      `const authLoaded = () => Object.keys(require.cache).some((file) => file.endsWith(require('node:path').join('auth', 'dist', 'index.js')));`,
      `class AddTool extends sdk.ToolContext { async execute({ a, b }) { return String(a + b); } }`,
      `sdk.Tool({ name: 'add', description: 'Add', inputSchema: { a: sdk.z.number(), b: sdk.z.number() } })(AddTool);`,
      `(async () => {`,
      `  const server = await sdk.create({ info: { name: 'lazy-auth', version: '1.0.0' }, tools: [AddTool] });`,
      `  await server.callTool('add', { a: 2, b: 3 });`,
      `  const afterCall = authLoaded();`,
      `  const isAnonymousSubject = sdk.isAnonymousSubject;`,
      `  const auth = require('@frontmcp/auth');`,
      `  const schemas = require('@frontmcp/auth/schemas');`,
      `  process.stdout.write(JSON.stringify({`,
      `    afterCall,`,
      `    afterRead: authLoaded(),`,
      `    sameFunction: isAnonymousSubject === auth.isAnonymousSubject,`,
      `    sameSchema: sdk.authOptionsSchema === schemas.authOptionsSchema && auth.authOptionsSchema === schemas.authOptionsSchema,`,
      `  }));`,
      `  await server.dispose();`,
      `})();`,
    ].join('\n');
    const result = JSON.parse(
      execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } }),
    );

    expect(result).toEqual({ afterCall: false, afterRead: true, sameFunction: true, sameSchema: true });
  });

  it('has the subject identifier claim name in @frontmcp/auth/schemas, without the helpers only token flows read', () => {
    const script = [
      `const schemas = require('@frontmcp/auth/schemas');`,
      `const auth = require('@frontmcp/auth');`,
      `process.stdout.write(JSON.stringify({ claim: schemas.SUBJECT_ID_CLAIM, helperInSchemas: 'subjectIdIssuerOf' in schemas, helper: typeof auth.subjectIdIssuerOf }));`,
    ].join('\n');
    const result = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: workspaceRoot }));

    expect(result).toEqual({ claim: 'sub_id', helperInSchemas: false, helper: 'function' });
  });
});

describe('@frontmcp/auth on a public-mode HTTP server (#948)', () => {
  it('stays unloaded through a tools/call, and loads with the first bearer token to verify', () => {
    const script = [
      `const sdk = require(${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))});`,
      `const authLoaded = () => Object.keys(require.cache).some((file) => file.endsWith(require('node:path').join('auth', 'dist', 'index.js')));`,
      `class AddTool extends sdk.ToolContext { async execute({ a, b }) { return String(a + b); } }`,
      `sdk.Tool({ name: 'add', description: 'Add', inputSchema: { a: sdk.z.number(), b: sdk.z.number() } })(AddTool);`,
      `class Calc {}`,
      `sdk.App({ name: 'calc', tools: [AddTool] })(Calc);`,
      `const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };`,
      `(async () => {`,
      `  const handler = await sdk.FrontMcpInstance.createFetchHandler({ info: { name: 'lazy-auth', version: '1.0.0' }, apps: [Calc], auth: { mode: 'public' }, logging: { level: sdk.LogLevel.Off } });`,
      `  const post = (body, extra = {}) => handler(new Request('http://localhost/', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) }));`,
      `  await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'lazy-auth', version: '1' } } })).text();`,
      `  const answer = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } });`,
      `  const realResponse = answer instanceof Response;`,
      `  const call = await answer.text();`,
      `  const afterCall = authLoaded();`,
      `  const unsigned = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl' });`,
      `  process.stdout.write(JSON.stringify({ answered: call.includes('"value":"5"'), realResponse, afterCall, unsignedStatus: unsigned.status, afterBearer: authLoaded() }));`,
      `})();`,
    ].join('\n');
    const result = JSON.parse(
      execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'test', MCP_SESSION_SECRET: 'a'.repeat(64) },
      }),
    );

    expect(result).toEqual({
      answered: true,
      realResponse: true,
      afterCall: false,
      unsignedStatus: 200,
      afterBearer: true,
    });
  });
});

describe('the discovery documents of a public-mode server (#948)', () => {
  it('load with the first request each one takes, not with another GET', () => {
    const [, start, other, prm] = initializedModules(
      'fetch:',
      'fetch:GET /health',
      'fetch:GET /.well-known/oauth-protected-resource',
    );
    const wellKnown = (step: Step) =>
      step.initialized.filter((source) => /auth\/flows\/well-known\.[a-z-]+\.flow\.ts$/.test(source));

    expect(wellKnown(start)).toEqual([]);
    expect(wellKnown(other)).toEqual([]);
    expect(wellKnown(prm)).toEqual(['libs/sdk/src/auth/flows/well-known.prm.flow.ts']);
  });
});

describe('the people sign-in routes (#948)', () => {
  it('are not built by a server without routes or people auth', () => {
    const [load, start] = initializedModules('fetch:');

    expect([...load.initialized, ...start.initialized]).not.toContain(
      'libs/sdk/src/http-route/people-sign-in.routes.ts',
    );
  });
});

describe('the OAuth flows of a public-mode server', () => {
  it('load with the first request that reaches each one', () => {
    const [, start, authorize, token] = initializedModules(
      'fetch:',
      'fetch:GET /oauth/authorize',
      'fetch:POST /oauth/token',
    );
    const oauthFlows = (step: Step) => step.initialized.filter((source) => OAUTH_FLOW_MODULE.test(source));

    expect(oauthFlows(start)).toEqual([]);
    expect(oauthFlows(authorize)).toEqual(['libs/sdk/src/auth/flows/oauth.authorize.flow.ts']);
    expect(oauthFlows(token)).toEqual(['libs/sdk/src/auth/flows/oauth.token.flow.ts']);
  });
});

describe('the WAG redemption chunk of the CommonJS build (#2009)', () => {
  function wagChunkLoaded(serverAuth: 'none' | 'local' | 'local-with-wag' | 'transparent'): boolean {
    const script = [
      `const { dirname, join } = require('node:path');`,
      `const { generateKeyPairSync } = require('node:crypto');`,
      `const entry = ${JSON.stringify(resolve(workspaceRoot, 'libs/sdk/dist/index.js'))};`,
      `const serverAuth = ${JSON.stringify(serverAuth)};`,
      `const sdk = require(entry);`,
      `const chunksDir = join(dirname(require.resolve(entry)), 'chunks');`,
      `const wagLoaded = () => Object.keys(require.cache).includes(join(chunksDir, 'wag.js'));`,
      `const report = (loaded) => process.stdout.write(JSON.stringify({ loaded }), () => process.exit(0));`,
      `void sdk.FrontMcpInstance;`,
      `require(join(chunksDir, 'http.js'));`,
      `if (serverAuth === 'none') { report(wagLoaded()); } else {`,
      `  class EchoTool extends sdk.ToolContext { async execute({ text }) { return text; } }`,
      `  sdk.Tool({ name: 'echo', description: 'Echo', inputSchema: { text: sdk.z.string() } })(EchoTool);`,
      `  class EchoApp {}`,
      `  sdk.App({ name: 'echo', tools: [EchoTool] })(EchoApp);`,
      `  const publicKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });`,
      `  const wagEntry = { profile: 'wag', id: 'platform', issuer: 'https://wip.platform.example', jwks: { keys: [{ ...publicKey, kid: 'wip-1', alg: 'ES256' }] }, scopes: ['read'] };`,
      `  const assertionGrants = serverAuth === 'local-with-wag' ? { assertionGrants: { allowPerInstanceReplay: true, issuers: [wagEntry] } } : {};`,
      `  const localAuth = { mode: 'local', local: { issuer: 'http://localhost' }, ...assertionGrants };`,
      `  const transparentAuth = { mode: 'transparent', provider: 'https://upstream.wip.example', expectedAudience: 'https://upstream.wip.example' };`,
      `  sdk.FrontMcpInstance.createFetchHandler({ info: { name: 'wag-chunk', version: '1.0.0' }, apps: [EchoApp], auth: serverAuth === 'transparent' ? transparentAuth : localAuth, logging: { level: sdk.LogLevel.Off } })`,
      `    .then(() => report(wagLoaded()), (error) => { process.stderr.write(String(error && error.stack)); process.exit(1); });`,
      `}`,
    ].join('\n');
    const result = JSON.parse(
      execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'test', MCP_SESSION_SECRET: 'a'.repeat(64) },
      }),
    );
    return result.loaded;
  }

  it('is not read with the SDK and its HTTP chunk', () => {
    expect(wagChunkLoaded('none')).toBe(false);
  });

  it('is not read by a local-mode server without a wag entry', () => {
    expect(wagChunkLoaded('local')).toBe(false);
  });

  it('is not read by a transparent server, which imports the WAG upstream notice (#2012)', () => {
    expect(wagChunkLoaded('transparent')).toBe(false);
  });

  it('is read at startup by a local-mode server with a wag entry', () => {
    expect(wagChunkLoaded('local-with-wag')).toBe(true);
  });
});
