import 'reflect-metadata';

import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { Tool, ToolContext } from '../../';
import { jsonSchema } from '../../../schema/json-schema';

// Type-level tests for elicitation forms (#1841), verified by `nx typecheck sdk`: each ts-expect-error must match a real
// type error.

@Tool({ name: 'approve', inputSchema: {} })
class ApproveTool extends ToolContext {
  async execute() {
    const zodAnswer = await this.elicit('Approve?', z.object({ approved: z.boolean() }));
    const shapeAnswer = await this.elicit('Approve?', { approved: z.boolean() });
    const valibotAnswer = await this.elicit('Approve?', toStandardJsonSchema(v.object({ approved: v.boolean() })));
    const arkAnswer = await this.elicit('Approve?', type({ approved: 'boolean', 'note?': 'string' }));
    const typeBoxAnswer = await this.elicit('Approve?', Type.Object({ approved: Type.Boolean() }));
    const jsonAnswer = await this.elicit(
      'Approve?',
      jsonSchema<{ approved: boolean }>({ type: 'object', properties: { approved: { type: 'boolean' } } }),
    );

    const approvals: Array<boolean | undefined> = [
      zodAnswer.content?.approved,
      shapeAnswer.content?.approved,
      valibotAnswer.content?.approved,
      arkAnswer.content?.approved,
      typeBoxAnswer.content?.approved,
      jsonAnswer.content?.approved,
    ];
    const note: string | undefined = arkAnswer.content?.note;

    // @ts-expect-error - the ArkType form's approved is a boolean, not a string
    const wrong: string | undefined = arkAnswer.content?.approved;
    // @ts-expect-error - the TypeBox form has no reason field
    void typeBoxAnswer.content?.reason;

    return { approvals, note, wrong };
  }
}

void ApproveTool;

describe('elicitation form types', () => {
  it('is checked by the TypeScript compiler', () => {
    expect(true).toBe(true);
  });
});
