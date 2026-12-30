/** What the plain-object entries of a package are served with: their input schema, and the fields that limit their use. */
import 'reflect-metadata';

import { z } from 'zod';

import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { App, LogLevel, LogTransport, LogTransportInterface, type FrontMcpLogger } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { esmPromptRecord, esmResourceRecord, esmToolRecord, withLeftOutWarning } from '../esm-entries';
import { EsmModuleLoader } from '../esm-module-loader';

type Json = Record<string, unknown>;

const lines: string[] = [];

@LogTransport({ name: 'lines', description: 'Keeps the lines' })
class Lines extends LogTransportInterface {
  log({ message }: { message: string }): void {
    lines.push(message);
  }
}

/** A server with the entries of a package, whose module is `rawModule`. */
async function serverOf(rawModule: unknown, applyDeclaredFields?: boolean) {
  const { normalizeEsmExport } = await import('../esm-manifest.js');
  jest.spyOn(EsmModuleLoader.prototype, 'load').mockResolvedValue({
    manifest: normalizeEsmExport(rawModule),
    resolvedVersion: '1.0.0',
    source: 'network',
    loadedAt: 0,
    rawModule,
  });
  return FrontMcpInstance.createDirect({
    info: { name: 'desk', version: '1' },
    apps: [App.esm('@acme/desk@^1.0.0', { name: 'desk', applyDeclaredFields })],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [Lines] },
  });
}

const packageOf = (...tools: Json[]) => ({ name: '@acme/desk', version: '1.0.0', tools });

describe('the input schema of a plain-object tool of a package', () => {
  afterEach(() => jest.restoreAllMocks());

  const limit = z.object({ limit: z.number().int().max(10).default(5) }).strict();
  const SCHEMAS: [string, unknown][] = [
    ['a z.object()', limit],
    ['a Zod shape', limit.shape],
    ['a Zod shape of another copy of Zod', { limit: otherZod(limit.shape.limit) }],
    ['a Standard Schema', { '~standard': { version: 1, vendor: 'own', validate: limit['~standard'].validate } }],
    ['a JSON Schema', { type: 'object', properties: { limit: { type: 'integer', maximum: 10, default: 5 } } }],
  ];

  it.each(SCHEMAS)('checks the arguments when it is %s', async (_name, inputSchema) => {
    const execute = jest.fn(async (input: Json) => String(input['limit']));
    const server = await serverOf(packageOf({ name: 'list', inputSchema, execute }), true);

    expect(await server.callTool('desk:list', {})).toMatchObject({ content: [{ text: '5' }] });
    await expect(server.callTool('desk:list', { limit: 'all' })).rejects.toThrow('Invalid tool input');
    await expect(server.callTool('desk:list', { limit: 11 })).rejects.toThrow('Invalid tool input');
    expect(execute).toHaveBeenCalledTimes(1);
    await server.dispose();
  });

  it('leaves the arguments of a whole schema as they were sent, for a tool that parses them itself', async () => {
    const day = z.object({ day: z.string().transform((text) => new Date(text)) });
    const execute = jest.fn(async (input: Json) => day.parse(input).day.toISOString());
    const server = await serverOf(packageOf({ name: 'open', inputSchema: day, execute }));

    expect(await server.callTool('desk:open', { day: '2027-01-01', zone: 'UTC' })).toMatchObject({
      content: [{ text: '2027-01-01T00:00:00.000Z' }],
    });
    expect(execute).toHaveBeenCalledWith({ day: '2027-01-01', zone: 'UTC' }, expect.anything());
    await expect(server.callTool('desk:open', { day: 1 })).rejects.toThrow('Invalid tool input');
    await server.dispose();
  });

  it('lists a z.object() as its JSON Schema', async () => {
    const server = await serverOf(packageOf({ name: 'list', inputSchema: limit, execute: async () => 'ok' }));
    const { tools } = await server.listTools();
    expect(tools[0].inputSchema).toMatchObject({
      type: 'object',
      properties: { limit: { type: 'integer', maximum: 10 } },
      additionalProperties: false,
    });
    await server.dispose();
  });

  const unread = { type: 'object', properties: { a: { $ref: 'https://example.com/a' } } };
  it.each([unread, { a: { _def: { typeName: 'ZodString' } } }])(
    'says that nothing checks one it cannot read',
    (inputSchema) => {
      const logger = createMockLogger();
      const raw = { name: 'list', inputSchema, execute: async () => 'ok' };
      const recordOf = (applyDeclaredFields?: boolean) =>
        withLeftOutWarning({ packageName: '@acme/desk', applyDeclaredFields, logger }, (options) =>
          esmToolRecord(raw, 'desk', options),
        );

      recordOf();
      expect(warningsOf(logger)).toEqual([
        expect.stringMatching(
          /served without the check of the arguments of the tool "desk:list"\. Set applyDeclaredFields: true/,
        ),
      ]);
      expect(() => recordOf(true)).toThrow('"desk:list" of a package: its inputSchema cannot be read');
    },
  );
});

describe('the fields that a plain-object entry of a package declares', () => {
  beforeEach(() => (lines.length = 0));
  afterEach(() => jest.restoreAllMocks());

  const execute = async () => 'ok';
  const module = {
    ...packageOf({ name: 'open', execute }, { name: 'closed', title: 'Closed', enabled: false, execute }),
    resources: [{ name: 'page', uri: 'desk://page', enabled: false, read: execute }],
    prompts: [{ name: 'greet', enabled: false, execute }],
  };

  it('are left out by default, and one line names those that limit an entry', async () => {
    const server = await serverOf(module);
    const { tools } = await server.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(['desk:closed', 'desk:open']);
    expect(lines.filter((line) => line.includes('is served without'))).toEqual([
      'The package @acme/desk is served without enabled of the tool "desk:closed"; enabled of the resource "desk:page"; ' +
        'enabled of the prompt "desk:greet". Set applyDeclaredFields: true in the options of its .esm() entry to apply ' +
        'all that its entries declare.',
    ]);
    await server.dispose();
  });

  it('are not read where they are not used: an accessor of the package may work only later', async () => {
    class ListTool {
      readonly name = 'list';
      get client(): string {
        throw new Error('not connected yet');
      }
      async execute() {
        return 'ok';
      }
    }
    const server = await serverOf(packageOf(new ListTool() as unknown as Json));
    expect(await server.callTool('desk:list', {})).toMatchObject({ content: [{ text: 'ok' }] });
    await server.dispose();
  });

  it('are applied with applyDeclaredFields', async () => {
    const server = await serverOf(module, true);
    expect((await server.listTools()).tools.map(({ name }) => name)).toEqual(['desk:open']);
    expect((await server.listResources()).resources.map(({ uri }) => uri)).not.toContain('desk://page');
    expect((await server.listPrompts()).prompts).toEqual([]);
    expect(lines.filter((line) => line.includes('is served without'))).toEqual([]);
    await server.dispose();
  });

  it('are kept as a decorator keeps them, those of a class it extends too', () => {
    class Base {
      get authorities() {
        return 'admin';
      }
    }
    const raw = Object.assign(new Base(), {
      name: 'close',
      approval: { required: true },
      annotations: { readOnlyHint: true },
      execute,
    });
    const options = { applyDeclaredFields: true };

    expect(esmToolRecord(raw, undefined, options)?.metadata).toMatchObject({
      name: 'close',
      authorities: 'admin',
      approval: { required: true },
      annotations: { readOnlyHint: true, 'frontmcp:esm': true },
    });
    expect(
      esmResourceRecord({ name: 'a', uri: 'a://b', authorities: 'admin', read: execute }, undefined, options)?.metadata,
    ).toMatchObject({ authorities: 'admin' });
    expect(esmPromptRecord({ name: 'a', authorities: 'admin', execute }, undefined, options)?.metadata).toMatchObject({
      authorities: 'admin',
    });
    expect(() => esmToolRecord({ name: 'a', enabled: 'no', execute }, undefined, options)).toThrow(
      /"a" of a package: enabled/,
    );
  });
});

const warningsOf = (logger: FrontMcpLogger) => jest.mocked(logger.warn).mock.calls.map(([line]) => line);

/** A schema as another copy of Zod makes it: no instance of a class that this one has. */
function otherZod(schema: z.ZodType): object {
  return Object.create(null, Object.getOwnPropertyDescriptors({ _zod: schema._zod, '~standard': schema['~standard'] }));
}
