import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { ToolContext, ToolKind, type ToolMetadata, type ToolRecord } from '../../common';
import { EntrySchemaError, InvalidOutputError } from '../../errors';
import { ToolInstance } from '../tool.instance';

class ForecastTool extends ToolContext {
  async execute() {
    return {};
  }
}

function forecastTool(metadata: Record<string, unknown>): ToolInstance {
  const record = {
    kind: ToolKind.CLASS_TOKEN,
    provide: ForecastTool,
    metadata: { name: 'forecast', inputSchema: {}, ...metadata } as unknown as ToolMetadata,
  } as unknown as ToolRecord;
  return new ToolInstance(record, createMockProviderRegistry(), createMockOwner());
}

const cityJsonSchema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
const tempJsonSchema = { type: 'object', properties: { temp: { type: 'number' } }, required: ['temp'] };

const outputs = {
  zod: z.object({ temp: z.number() }),
  valibot: toStandardJsonSchema(v.object({ temp: v.number() })),
  arktype: type({ temp: 'number' }),
  'json-schema': tempJsonSchema,
};

describe('ToolInstance with a Standard Schema or JSON Schema', () => {
  it.each([
    ['valibot', toStandardJsonSchema(v.object({ city: v.string() }))],
    ['arktype', type({ city: 'string' })],
    ['json-schema', cityJsonSchema],
    ['zod', z.object({ city: z.string() })],
  ])('lists the %s input as JSON Schema', async (_vendor, inputSchema) => {
    const tool = forecastTool({ inputSchema });
    await tool.ready;
    expect(tool.getInputJsonSchema()).toMatchObject(cityJsonSchema);
  });

  it('lists inputJsonSchema for a schema that gives none and still validates with the schema', async () => {
    const tool = forecastTool({ inputSchema: v.object({ city: v.string() }), inputJsonSchema: cityJsonSchema });
    await tool.ready;
    expect(tool.getInputJsonSchema()).toEqual(cityJsonSchema);
    await expect(tool.parseInput({ name: 'forecast', arguments: { city: 1 } })).rejects.toThrow(z.ZodError);
  });

  it.each(Object.entries(outputs))('lists the %s output as an object JSON Schema', async (_vendor, outputSchema) => {
    const tool = forecastTool({ outputSchema });
    await tool.ready;
    expect(tool.getOutputJsonSchema()).toMatchObject(tempJsonSchema);
    expect(tool.getUnlistedOutputSchemaReason()).toBeUndefined();
  });

  it.each(Object.entries(outputs))('validates the %s output into structuredContent', (_vendor, outputSchema) => {
    const tool = forecastTool({ outputSchema });
    const result = tool.parseOutput({ temp: 21 });
    expect(result.structuredContent).toMatchObject({ temp: 21 });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ temp: 21 });
    expect(() => tool.parseOutput({ temp: 'warm' })).toThrow(InvalidOutputError);
  });

  it('checks the structuredContent of a returned CallToolResult against a Standard Schema output', () => {
    const tool = forecastTool({ outputSchema: outputs.arktype });
    const answer = { content: [{ type: 'text', text: '{}' }], structuredContent: { temp: 'warm' } };
    expect(() => tool.parseOutput(answer)).toThrow(InvalidOutputError);
  });

  it('leaves a non-object output out of tools/list with a reason', async () => {
    const tool = forecastTool({ outputSchema: type('string') });
    await tool.ready;
    expect(tool.getOutputJsonSchema()).toBeNull();
    expect(tool.getUnlistedOutputSchemaReason()).toMatch(/not an object schema/);
  });

  it('stops startup for an output schema that gives no JSON Schema unless outputJsonSchema is set', async () => {
    await expect(forecastTool({ outputSchema: v.object({ temp: v.number() }) }).ready).rejects.toThrow(
      EntrySchemaError,
    );
    const tool = forecastTool({ outputSchema: v.object({ temp: v.number() }), outputJsonSchema: tempJsonSchema });
    await tool.ready;
    expect(tool.getOutputJsonSchema()).toEqual(tempJsonSchema);
  });
});
