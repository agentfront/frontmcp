/**
 * A CommonJS process runs zod from @frontmcp/lazy-zod's own ASCII bundle (dist/zod.js), which loads a locale other
 * than English from the zod package the first time it is read (#951). Schemas built with it and with the application's
 * own zod compose, and their messages are zod's.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-webmcp`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { workspaceRoot } from './helpers/browser-bundle';

function run(lines: string[]): Record<string, unknown> {
  const script = [
    `const zodFiles = () => Object.keys(require.cache).filter((file) => /[\\\\/]node_modules[\\\\/]zod[\\\\/]/.test(file)).length;`,
    ...lines,
  ].join('\n');
  return JSON.parse(
    execFileSync(process.execPath, ['-e', script], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test' },
    }),
  );
}

// Invalid values a schema refuses, one per kind of message zod's English locale writes
const REFUSALS = [
  `z.string().safeParse(1)`,
  `z.number().min(5).safeParse(2)`,
  `z.string().max(2).safeParse('abc')`,
  `z.array(z.number()).min(2).safeParse([1])`,
  `z.enum(['a', 'b']).safeParse('c')`,
  `z.literal('x').safeParse('y')`,
  `z.object({ a: z.number() }).strict().safeParse({ a: 1, b: 2 })`,
  `z.union([z.string(), z.number()]).safeParse(true)`,
  `z.email().safeParse('nope')`,
  `z.url().safeParse('nope')`,
  `z.int().safeParse(1.5)`,
  `z.object({ a: z.string() }).safeParse({})`,
];

describe("@frontmcp/lazy-zod's zod bundle", () => {
  it('is ASCII, so V8 keeps its source one byte per character', () => {
    const bundle = readFileSync(resolve(workspaceRoot, 'libs/lazy-zod/dist/zod.js'), 'latin1');

    expect(bundle).not.toMatch(/[^\x00-\x7f]/);
  });

  it('serves the SDK without the zod package, with the messages the zod package writes', () => {
    const result = run([
      `const sdk = require('./libs/sdk/dist/index.js');`,
      `const loadedWithSdk = zodFiles();`,
      `const z = require('@frontmcp/lazy-zod').eagerZ;`,
      `const bundled = [${REFUSALS.join(', ')}].map((r) => r.error.issues);`,
      `const zodPackage = zodFiles();`,
      `{ const { z } = require('zod'); var fromPackage = [${REFUSALS.join(', ')}].map((r) => r.error.issues); }`,
      `process.stdout.write(JSON.stringify({ loadedWithSdk, zodPackage, same: JSON.stringify(bundled) === JSON.stringify(fromPackage), messages: bundled.map((issues) => issues.map((i) => i.message)) }));`,
    ]);

    expect(result.loadedWithSdk).toBe(0);
    expect(result.zodPackage).toBe(0);
    expect(result.same).toBe(true);
    expect(result.messages).toMatchInlineSnapshot(`
      [
        [
          "Invalid input: expected string, received number",
        ],
        [
          "Too small: expected number to be >=5",
        ],
        [
          "Too big: expected string to have <=2 characters",
        ],
        [
          "Too small: expected array to have >=2 items",
        ],
        [
          "Invalid option: expected one of "a"|"b"",
        ],
        [
          "Invalid input: expected "x"",
        ],
        [
          "Unrecognized key: "b"",
        ],
        [
          "Invalid input",
        ],
        [
          "Invalid email address",
        ],
        [
          "Invalid URL",
        ],
        [
          "Invalid input: expected int, received number",
        ],
        [
          "Invalid input: expected string, received undefined",
        ],
      ]
    `);
  });

  it("reads another locale from the zod package when it is first used, as zod's own z.locales does", () => {
    const result = run([
      `const { z } = require('@frontmcp/lazy-zod/zod');`,
      `const before = zodFiles();`,
      `const fr = z.locales.fr;`,
      `z.config(fr());`,
      `const message = z.string().safeParse(1).error.issues[0].message;`,
      `const fromPackage = require('zod').z.string().safeParse(1).error.issues[0].message;`,
      `z.config(z.locales.en());`,
      `process.stdout.write(JSON.stringify({ before, after: zodFiles() > 0, message, sameAsPackage: message === fromPackage, locales: Object.keys(z.locales).length }));`,
    ]);

    expect(result).toEqual({
      before: 0,
      after: true,
      message: 'Entrée invalide : chaîne de caractères attendu, nombre reçu',
      sameAsPackage: true,
      locales: 63,
    });
  });

  it("composes with the application's own zod: instanceof, errors, descriptions and Standard Schema", () => {
    const result = run([
      `const lazy = require('@frontmcp/lazy-zod');`,
      `const { z } = lazy;`,
      `const app = require('zod');`,
      `const shape = z.object({ a: app.z.number().describe('the first number'), b: z.string() });`,
      `const ok = shape.safeParse({ a: 1, b: 'x' }).success;`,
      `const refused = shape.safeParse({ a: 'one', b: 'x' });`,
      `const thrown = (() => { try { app.z.number().parse('x'); } catch (error) { return error instanceof lazy.ZodError; } })();`,
      `const json = lazy.toJSONSchema(shape);`,
      `const standard = shape['~standard'].validate({ a: 2, b: 'y' });`,
      `process.stdout.write(JSON.stringify({ ok, refusedPath: refused.error.issues[0].path, appInstance: app.z.number() instanceof lazy.ZodType, ownInstance: z.string() instanceof app.ZodString, thrown, description: json.properties.a.description, standard }));`,
    ]);

    expect(result).toEqual({
      ok: true,
      refusedPath: ['a'],
      appInstance: true,
      ownInstance: true,
      thrown: true,
      description: 'the first number',
      standard: { value: { a: 2, b: 'y' } },
    });
  });

  it('serves a tool whose input schema the application wrote with its own zod', () => {
    const result = run([
      `const sdk = require('./libs/sdk/dist/index.js');`,
      `const app = require('zod');`,
      `class AddTool extends sdk.ToolContext { async execute({ a, b }) { return String(a + b); } }`,
      `sdk.Tool({ name: 'add', description: 'Add', inputSchema: { a: app.z.number().describe('first'), b: sdk.z.number() } })(AddTool);`,
      `(async () => {`,
      `  const server = await sdk.create({ info: { name: 'mixed-zod', version: '1.0.0' }, tools: [AddTool] });`,
      `  const answer = await server.callTool('add', { a: 2, b: 3 });`,
      `  const refusal = await server.callTool('add', { a: 'two', b: 3 }).catch((error) => ({ error: error.message }));`,
      `  const { tools } = await server.listTools();`,
      `  process.stdout.write(JSON.stringify({ answer: answer.structuredContent ?? answer.content, refused: JSON.stringify(refusal).includes('expected number'), description: tools[0].inputSchema.properties.a.description }));`,
      `  await server.dispose();`,
      `})();`,
    ]);

    expect(result).toEqual({ answer: { value: '5' }, refused: true, description: 'first' });
  });
});
