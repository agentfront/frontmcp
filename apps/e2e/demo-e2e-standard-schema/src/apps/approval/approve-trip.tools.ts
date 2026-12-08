import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { jsonSchema, Tool, ToolContext, z, type ElicitResult } from '@frontmcp/sdk';

// One approval form per schema library: { approved: boolean, note?: string of at most 20 characters } (#1841)

function approvalOf(answer: ElicitResult<{ approved: boolean; note?: string }>) {
  return { status: answer.status, approved: answer.content?.approved ?? false, note: answer.content?.note ?? '' };
}

@Tool({ name: 'approve-trip-zod', description: 'Ask for approval with a Zod form', inputSchema: {} })
export class ApproveTripZodTool extends ToolContext {
  async execute() {
    return approvalOf(
      await this.elicit('Approve the trip?', z.object({ approved: z.boolean(), note: z.string().max(20).optional() })),
    );
  }
}

@Tool({ name: 'approve-trip-valibot', description: 'Ask for approval with a Valibot form', inputSchema: {} })
export class ApproveTripValibotTool extends ToolContext {
  async execute() {
    const form = toStandardJsonSchema(
      v.object({ approved: v.boolean(), note: v.optional(v.pipe(v.string(), v.maxLength(20))) }),
    );
    return approvalOf(await this.elicit('Approve the trip?', form));
  }
}

@Tool({ name: 'approve-trip-arktype', description: 'Ask for approval with an ArkType form', inputSchema: {} })
export class ApproveTripArkTypeTool extends ToolContext {
  async execute() {
    return approvalOf(await this.elicit('Approve the trip?', type({ approved: 'boolean', 'note?': 'string<=20' })));
  }
}

@Tool({ name: 'approve-trip-typebox', description: 'Ask for approval with a TypeBox form', inputSchema: {} })
export class ApproveTripTypeBoxTool extends ToolContext {
  async execute() {
    const form = Type.Object({ approved: Type.Boolean(), note: Type.Optional(Type.String({ maxLength: 20 })) });
    return approvalOf(await this.elicit('Approve the trip?', form));
  }
}

@Tool({ name: 'approve-trip-json-schema', description: 'Ask for approval with a JSON Schema form', inputSchema: {} })
export class ApproveTripJsonSchemaTool extends ToolContext {
  async execute() {
    const form = jsonSchema<{ approved: boolean; note?: string }>({
      type: 'object',
      properties: { approved: { type: 'boolean' }, note: { type: 'string', maxLength: 20 } },
      required: ['approved'],
    });
    return approvalOf(await this.elicit('Approve the trip?', form));
  }
}
