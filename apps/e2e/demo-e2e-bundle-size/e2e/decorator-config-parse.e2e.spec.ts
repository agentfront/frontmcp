/**
 * @FrontMcp and @App parse their metadata with the schemas of the keys it sets and of its auth mode alone (#948): the
 * built SDK stores what the full schemas return, and refuses what they refuse with their errors. @Tool does the
 * same, and @Flow stores the schemas a flow names without building them.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-webmcp`.
 */
import { execFileSync } from 'node:child_process';

import { workspaceRoot } from './helpers/browser-bundle';

function run(lines: string[]): Record<string, unknown> {
  const script = [`const sdk = require('./libs/sdk/dist/index.js');`, ...lines].join('\n');
  return JSON.parse(
    execFileSync(process.execPath, ['-e', script], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', FRONTMCP_BUILD_EXTRACT: '' },
    }),
  );
}

describe('the metadata @FrontMcp and @App store', () => {
  it('is what the full schemas return, for each auth mode', () => {
    const result = run([
      `const same = [];`,
      `for (const auth of [{ mode: 'public' }, { mode: 'transparent', provider: 'https://auth.example.com' }, { mode: 'local' }]) {`,
      `  class App1 {}`,
      `  const appMetadata = { name: 'crm', auth };`,
      `  sdk.App(appMetadata)(App1);`,
      `  const config = { info: { name: 'parse', version: '1.0.0' }, apps: [App1], serve: false, auth, logging: { level: sdk.LogLevel.Off } };`,
      `  class Server {}`,
      `  sdk.FrontMcp(config)(Server);`,
      `  const stored = sdk.getDecoratorConfig(Server);`,
      `  const expected = sdk.frontMcpMetadataSchema.parse({ ...config, __sourceDir: stored.__sourceDir });`,
      `  same.push(JSON.stringify(stored) === JSON.stringify(expected) && stored.auth.mode === auth.mode);`,
      `}`,
      `process.stdout.write(JSON.stringify({ same }));`,
    ]);

    expect(result).toEqual({ same: [true, true, true] });
  });

  it('refuses a bad option and a bad auth with the errors of the full schemas', () => {
    const result = run([
      `const refusal = (decorate) => { try { decorate(); return 'accepted'; } catch (error) { return error.message; } };`,
      `class App1 {}`,
      `sdk.App({ name: 'crm' })(App1);`,
      `const badHttp = { info: { name: 'parse', version: '1.0.0' }, apps: [App1], serve: false, http: { port: 'eighty' } };`,
      `const config = refusal(() => sdk.FrontMcp(badHttp)(class Server {}));`,
      `const expectedConfig = JSON.stringify(sdk.frontMcpMetadataSchema.safeParse(badHttp).error.format().http, null, 2);`,
      `const badAuth = { name: 'crm', auth: { mode: 'public', issuer: 3 } };`,
      `const app = refusal(() => sdk.App(badAuth)(class App2 {}));`,
      `const appIssues = sdk.frontMcpLocalAppMetadataSchema.safeParse(badAuth).error.issues;`,
      `process.stdout.write(JSON.stringify({ config: config.includes(expectedConfig), app: app === sdk.frontMcpLocalAppMetadataSchema.safeParse(badAuth).error.message, appPath: appIssues[0].path }));`,
    ]);

    expect(result).toEqual({ config: true, app: true, appPath: ['auth'] });
  });
});

describe('the metadata @Tool stores', () => {
  it('is what frontMcpToolMetadataSchema returns, and a tool it refuses gets that schema’s error', () => {
    const result = run([
      `const metadata = { name: 'add', inputSchema: {}, annotations: { readOnlyHint: true }, custom: 1 };`,
      `class Add {}`,
      `sdk.Tool(metadata)(Add);`,
      `const expected = sdk.frontMcpToolMetadataSchema.parse(metadata);`,
      `const stored = {};`,
      `for (const key of Object.keys(expected)) {`,
      `  const token = sdk.FrontMcpToolTokens[key];`,
      `  stored[key] = token ? Reflect.getMetadata(token, Add) : Reflect.getMetadata(sdk.extendedToolMetadata, Add)[key];`,
      `}`,
      `const refused = { inputSchema: {}, tags: [''] };`,
      `let error;`,
      `try { sdk.Tool(refused)(class Refused {}); } catch (e) { error = e.message; }`,
      `process.stdout.write(JSON.stringify({`,
      `  same: JSON.stringify(stored) === JSON.stringify(expected),`,
      `  sameError: error === sdk.frontMcpToolMetadataSchema.safeParse(refused).error.message,`,
      `}));`,
    ]);

    expect(result).toEqual({ same: true, sameError: true });
  });
});

describe('the metadata @Flow stores', () => {
  it('keeps a flow’s schemas unbuilt, and refuses what frontMcpFlowMetadataSchema refuses with its error', () => {
    const result = run([
      `const { internalZ: z } = require('@frontmcp/lazy-zod');`,
      `const built = (schema) => schema[Symbol.for('@frontmcp/lazy-zod.LazyZodSchema.target')].isMaterialized;`,
      `const inputSchema = z.object({ request: z.object({ id: z.string() }) });`,
      `const outputSchema = z.object({ text: z.string() });`,
      `class Run {}`,
      `sdk.Flow({ name: 'demo:run', plan: { execute: ['run'] }, inputSchema, outputSchema })(Run);`,
      `const refused = { name: 'demo:run', plan: 1, inputSchema };`,
      `let error;`,
      `try { sdk.Flow(refused)(class Refused {}); } catch (e) { error = e.message; }`,
      `process.stdout.write(JSON.stringify({`,
      `  built: [built(inputSchema), built(outputSchema)],`,
      `  sameError: error === sdk.frontMcpFlowMetadataSchema.safeParse(refused).error.message,`,
      `}));`,
    ]);

    expect(result).toEqual({ built: [false, false], sameError: true });
  });
});
