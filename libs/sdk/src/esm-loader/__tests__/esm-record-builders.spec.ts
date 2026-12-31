import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { normalizeToolFromEsmExport } from '../../app/instances/esm-normalize.utils';
import { resolveEntrySchema } from '../../schema/entry-schema';
import { createEsmToolInstance } from '../factories/esm-instance-factories';
import {
  buildEsmPromptRecord,
  buildEsmResourceRecord,
  buildEsmToolRecord,
  type EsmPromptDefinition,
  type EsmResourceDefinition,
  type EsmToolDefinition,
} from '../factories/esm-record-builders';

describe('esm-record-builders', () => {
  describe('buildEsmToolRecord()', () => {
    const baseTool: EsmToolDefinition = {
      name: 'echo',
      description: 'Echoes input',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      execute: jest.fn(),
    };

    it('builds a record with correct metadata', () => {
      const record = buildEsmToolRecord(baseTool);

      expect(record.kind).toBe('CLASS_TOKEN');
      expect(record.metadata.name).toBe('echo');
      expect(record.metadata.id).toBe('echo');
      expect(record.metadata.description).toBe('Echoes input');
      expect(resolveEntrySchema(record.metadata.inputSchema).jsonSchema('input')).toEqual(baseTool.inputSchema);
      expect(record.provide).toBeDefined();
    });

    it('adds namespace prefix when provided', () => {
      const record = buildEsmToolRecord(baseTool, 'my-pkg');
      expect(record.metadata.name).toBe('my-pkg.echo');
      expect(record.metadata.id).toBe('my-pkg.echo');
    });

    it('sets esm annotations', () => {
      const record = buildEsmToolRecord(baseTool);
      const annotations = record.metadata.annotations as Record<string, unknown>;
      expect(annotations['frontmcp:esm']).toBe(true);
      expect(annotations['frontmcp:esmTool']).toBe('echo');
    });

    it('uses default description when not provided', () => {
      const tool: EsmToolDefinition = { name: 'bare', execute: jest.fn() };
      const record = buildEsmToolRecord(tool);
      expect(record.metadata.description).toBe('ESM tool: bare');
    });

    it('provide is a class with the correct name', () => {
      const record = buildEsmToolRecord(baseTool);
      expect(record.provide.name).toBe('EsmTool_echo');
    });

    it('keeps the other metadata the tool declares, with the esm annotations added to its own', () => {
      const declared = {
        title: 'Echo',
        tags: ['text'],
        aliases: ['say'],
        annotations: { readOnlyHint: true },
        availableWhen: { surface: ['mcp'] },
        timeout: { executeMs: 500 },
      } satisfies Partial<EsmToolDefinition>;
      const { metadata } = buildEsmToolRecord({ ...baseTool, ...declared });

      expect(metadata).toMatchObject(declared);
      expect(metadata.annotations).toEqual({
        readOnlyHint: true,
        'frontmcp:esm': true,
        'frontmcp:esmTool': 'echo',
      });
      expect(metadata).not.toHaveProperty('execute');
    });

    it('refuses metadata @Tool refuses, naming the tool and the field', () => {
      const tool = { ...baseTool, visibility: 'secret' } as unknown as EsmToolDefinition;
      expect(() => buildEsmToolRecord(tool, 'pkg')).toThrow(/"pkg\.echo" of a package: visibility: /);
    });

    it('reads a schema that is no object as @Tool does: a named output kind is kept, any other is refused', () => {
      const build = (schemas: object) => {
        const tool = normalizeToolFromEsmExport({ ...baseTool, ...schemas });
        return tool && buildEsmToolRecord(tool).metadata;
      };
      expect(build({ outputSchema: 'image' })?.outputSchema).toBe('image');
      expect(() => build({ outputSchema: 'picture' })).toThrow(/"echo" of a package: outputSchema/);
      expect(() => build({ inputSchema: 'message' })).toThrow(/"echo" of a package: inputSchema/);
    });

    it('takes a Zod raw shape as it is', () => {
      const zodShape = {
        message: z.string(),
        count: z.number().optional(),
      };
      const tool: EsmToolDefinition = {
        name: 'zod-tool',
        inputSchema: zodShape as unknown as Record<string, unknown>,
        execute: jest.fn(),
      };
      const record = buildEsmToolRecord(tool);
      expect(record.metadata.inputSchema).toBe(zodShape);
    });

    it('handles undefined inputSchema', () => {
      const tool: EsmToolDefinition = {
        name: 'no-schema',
        execute: jest.fn(),
      };
      const record = buildEsmToolRecord(tool);
      expect(record.metadata.inputSchema).toEqual({});
    });
  });

  describe('the inputSchema of a tool', () => {
    const parse = (inputSchema: unknown, args: unknown) =>
      resolveEntrySchema(
        buildEsmToolRecord({ name: 'order', inputSchema: inputSchema as Record<string, unknown>, execute: jest.fn() })
          .metadata.inputSchema,
      ).zod.safeParseAsync(args);

    it("fills in a JSON Schema's defaults, a required property's too", async () => {
      const schema = {
        type: 'object',
        properties: { item: { type: 'string' }, count: { type: 'integer', default: 1 } },
        required: ['item', 'count'],
      };
      expect(await parse(schema, { item: 'tea' })).toEqual({ success: true, data: { item: 'tea', count: 1 } });
    });

    it('takes the arguments that the definition of a $ref takes, where another one has the same name', async () => {
      const schema = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        $defs: { note: { type: 'string', pattern: '[a-z]+@' } },
        definitions: { note: { type: 'string' } },
        properties: { note: { $ref: '#/definitions/note' } },
      };
      expect(await parse(schema, { note: 'tea' })).toEqual({ success: true, data: { note: 'tea' } });
    });

    it('refuses arguments with too many levels, and fills in the defaults of all others', async () => {
      const node = { type: 'object', properties: { size: { default: 1 }, next: { $ref: '#/$defs/node' } } };
      const schema = {
        type: 'object',
        properties: { unit: { default: 'kg' }, node: { $ref: '#/$defs/node' } },
        $defs: { node },
      };
      const nodeOf = (levels: number, fields: object): object =>
        levels > 1 ? { ...fields, next: nodeOf(levels - 1, fields) } : fields;

      expect(await parse(schema, { node: nodeOf(20, {}) })).toEqual({
        success: true,
        data: { unit: 'kg', node: nodeOf(20, { size: 1 }) },
      });
      const { error } = await parse(schema, { node: nodeOf(300, {}) });
      expect(error?.issues.map(({ message }) => message)).toEqual(['the value has too many levels']);
    });

    it.each([
      ['not', { properties: { item: { type: 'string', not: { enum: ['none'] } } } }, { item: 'none' }],
      [
        'if and then',
        { properties: { gift: {}, note: {} }, if: { required: ['gift'] }, then: { required: ['note'] } },
        { gift: true },
      ],
      ['dependentRequired', { properties: { gift: {}, note: {} }, dependentRequired: { gift: ['note'] } }, { gift: 1 }],
      [
        'a nested object without a type',
        { properties: { to: { properties: { city: { type: 'string' } } } } },
        { to: { city: 4 } },
      ],
    ])('checks the arguments against a JSON Schema with %s', async (_keyword, schema, refused) => {
      const inputSchema = { type: 'object', ...schema };
      expect((await parse(inputSchema, {})).success).toBe(true);
      expect((await parse(inputSchema, refused)).success).toBe(false);
    });

    it('checks the arguments against a JSON Schema with a pattern and a $ref into a definition', async () => {
      const address = { type: 'string', pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' };
      const $defs = { order: { type: 'object', properties: { mail: address } } };
      const schema = { type: 'object', properties: { mail: { $ref: '#/$defs/order/properties/mail' } }, $defs };

      expect(await parse(schema, { mail: 'a@b.co' })).toEqual({ success: true, data: { mail: 'a@b.co' } });
      expect((await parse(schema, { mail: 'a@b' })).success).toBe(false);
    });

    it('takes what a JSON Schema with a oneOf of required lists accepts', async () => {
      const schema = {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        oneOf: [{ required: ['id'] }, { required: ['name'] }],
      };
      expect(await parse(schema, { id: 'a' })).toEqual({ success: true, data: { id: 'a' } });
      expect((await parse(schema, { id: 'a', name: 'b' })).success).toBe(false);
      expect((await parse(schema, {})).success).toBe(false);
    });

    it('reads a JSON Schema of draft-07', async () => {
      const schema = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: { count: { type: 'integer', exclusiveMinimum: 0 } },
      };
      expect(await parse(schema, { count: 2 })).toEqual({ success: true, data: { count: 2 } });
      expect((await parse(schema, { count: '2' })).success).toBe(false);
    });

    it('takes a z.object(), a Standard Schema and a TypeBox schema', async () => {
      for (const schema of [
        z.object({ count: z.number().default(1) }),
        toStandardJsonSchema(v.object({ count: v.optional(v.number(), 1) })),
        Type.Object({ count: Type.Number({ default: 1 }) }),
      ]) {
        expect(await parse(schema, {})).toEqual({ success: true, data: { count: 1 } });
        expect((await parse(schema, { count: 'one' })).success).toBe(false);
      }
    });

    it('stops the load of a tool whose JSON Schema cannot be compiled, or describes no object', async () => {
      const load = (inputSchema: Record<string, unknown>) =>
        createEsmToolInstance(
          { name: 'order', inputSchema, execute: jest.fn() },
          createMockProviderRegistry(),
          createMockOwner(),
        ).ready;

      await expect(
        load({ type: 'object', properties: { item: { type: 'string', pattern: '(?i)^tea' } } }),
      ).rejects.toThrow(/Tool "order": its inputSchema/);
      await expect(load({ properties: { item: { type: 'string' } } })).rejects.toThrow(
        'its inputSchema must describe an object',
      );
    });
  });

  describe('buildEsmResourceRecord()', () => {
    const baseResource: EsmResourceDefinition = {
      name: 'status',
      description: 'Server status',
      uri: 'status://server',
      mimeType: 'application/json',
      read: jest.fn(),
    };

    it('builds a record with correct metadata', () => {
      const record = buildEsmResourceRecord(baseResource);

      expect(record.kind).toBe('CLASS_TOKEN');
      expect(record.metadata.name).toBe('status');
      expect(record.metadata.description).toBe('Server status');
      expect(record.metadata.uri).toBe('status://server');
      expect(record.metadata.mimeType).toBe('application/json');
    });

    it('adds namespace prefix when provided', () => {
      const record = buildEsmResourceRecord(baseResource, 'ns');
      expect(record.metadata.name).toBe('ns.status');
    });

    it('uses default description when not provided', () => {
      const resource: EsmResourceDefinition = {
        name: 'bare',
        uri: 'bare://res',
        read: jest.fn(),
      };
      const record = buildEsmResourceRecord(resource);
      expect(record.metadata.description).toBe('ESM resource: bare');
    });

    it('keeps the other metadata the resource declares, and refuses what @Resource refuses', () => {
      const declared = { title: 'Status', availableWhen: { surface: ['mcp' as const] } };
      const { metadata } = buildEsmResourceRecord({ ...baseResource, ...declared });
      expect(metadata).toMatchObject(declared);
      expect(metadata).not.toHaveProperty('read');

      const untitled = { ...baseResource, title: 4 } as unknown as EsmResourceDefinition;
      expect(() => buildEsmResourceRecord(untitled)).toThrow(/"status" of a package: title: /);
    });

    it('provide is a class with the correct name', () => {
      const record = buildEsmResourceRecord(baseResource);
      expect(record.provide.name).toBe('EsmResource_status');
    });
  });

  describe('buildEsmPromptRecord()', () => {
    const basePrompt: EsmPromptDefinition = {
      name: 'greeter',
      description: 'Greets a user',
      arguments: [
        { name: 'name', description: 'Name', required: true },
        { name: 'style', description: 'Style', required: false },
      ],
      execute: jest.fn(),
    };

    it('builds a record with correct metadata', () => {
      const record = buildEsmPromptRecord(basePrompt);

      expect(record.kind).toBe('CLASS_TOKEN');
      expect(record.metadata.name).toBe('greeter');
      expect(record.metadata.description).toBe('Greets a user');
      expect(record.metadata.arguments).toEqual([
        { name: 'name', description: 'Name', required: true },
        { name: 'style', description: 'Style', required: false },
      ]);
    });

    it('adds namespace prefix when provided', () => {
      const record = buildEsmPromptRecord(basePrompt, 'pkg');
      expect(record.metadata.name).toBe('pkg.greeter');
    });

    it('uses default description when not provided', () => {
      const prompt: EsmPromptDefinition = { name: 'bare', execute: jest.fn() };
      const record = buildEsmPromptRecord(prompt);
      expect(record.metadata.description).toBe('ESM prompt: bare');
    });

    it('uses empty arguments array when not provided', () => {
      const prompt: EsmPromptDefinition = { name: 'no-args', execute: jest.fn() };
      const record = buildEsmPromptRecord(prompt);
      expect(record.metadata.arguments).toEqual([]);
    });

    it('keeps the other metadata the prompt declares, and refuses what @Prompt refuses', () => {
      const declared = { title: 'Greeting', argsSchema: { name: z.string() } };
      const { metadata } = buildEsmPromptRecord({ ...basePrompt, ...declared, arguments: undefined });
      expect(metadata).toMatchObject(declared);
      expect(metadata.arguments).toBeUndefined();
      expect(metadata).not.toHaveProperty('execute');

      const untitled = { ...basePrompt, title: 4 } as unknown as EsmPromptDefinition;
      expect(() => buildEsmPromptRecord(untitled)).toThrow(/"greeter" of a package: title: /);
    });

    it('provide is a class with the correct name', () => {
      const record = buildEsmPromptRecord(basePrompt);
      expect(record.provide.name).toBe('EsmPrompt_greeter');
    });
  });
});
