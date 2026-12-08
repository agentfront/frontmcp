import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { toJSONSchema, z } from '@frontmcp/lazy-zod';

import { FrontMcpContext } from '../../../context';
import { EntrySchemaError, InvalidInputError } from '../../../errors';
import { elicitFormSchemaOf, elicitRequestedSchemaOf } from '../../../schema/entry-schema';
import { type ElicitResult } from '../../elicitation.types';
import { performElicit, type ElicitHelperDeps } from '../elicit.helper';

const approvalJsonSchema = {
  type: 'object',
  properties: { approved: { type: 'boolean' }, note: { type: 'string', maxLength: 20 } },
  required: ['approved'],
};

const approvalForms: Record<string, unknown> = {
  zod: z.object({ approved: z.boolean(), note: z.string().max(20).optional() }),
  'zod raw shape': { approved: z.boolean(), note: z.string().max(20).optional() },
  valibot: toStandardJsonSchema(
    v.object({ approved: v.boolean(), note: v.optional(v.pipe(v.string(), v.maxLength(20))) }),
  ),
  arktype: type({ approved: 'boolean', 'note?': 'string<=20' }),
  typebox: Type.Object({ approved: Type.Boolean(), note: Type.Optional(Type.String({ maxLength: 20 })) }),
  'json-schema': approvalJsonSchema,
};

/** A form's JSON Schema without the dialect, and without the closed-object marker Zod adds to what it outputs. */
function withoutDialect(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _dialect, additionalProperties: _closed, ...rest } = schema;
  return rest;
}

/** A 2026-07-28 request whose client answers every question with `answer`, recording what it was asked. */
function mrtrAnswering(answer: ElicitResult, asked: Array<Record<string, unknown>>): ElicitHelperDeps {
  const context = {
    getMrtrExchange: () => ({
      clientDeclaredRevision: true,
      resolveElicitation: (pending: Record<string, unknown>) => {
        asked.push(pending);
        return answer;
      },
    }),
  } as unknown as FrontMcpContext;
  return {
    sessionId: undefined,
    getClientCapabilities: () => undefined,
    tryGetContext: () => context,
    entryName: 'approve',
    entryInput: {},
    elicitationEnabled: true,
  };
}

describe('an elicitation form declared with any schema (#1841)', () => {
  it.each(Object.entries(approvalForms))('asks for a %s form with the same requestedSchema', async (_library, form) => {
    const asked: Array<Record<string, unknown>> = [];
    await performElicit(mrtrAnswering({ status: 'decline' }, asked), 'Approve?', form as never);

    const golden = withoutDialect(toJSONSchema(approvalForms['zod'] as z.ZodType) as Record<string, unknown>);
    expect(withoutDialect(asked[0]['requestedSchema'] as Record<string, unknown>)).toEqual(golden);
  });

  it.each(Object.entries(approvalForms))(
    'checks the answer to a %s form with its own library',
    async (_library, form) => {
      const accepted = await performElicit(
        mrtrAnswering({ status: 'accept', content: { approved: true, note: 'ok' } }, []),
        'Approve?',
        form as never,
      );
      expect(accepted).toEqual({ status: 'accept', content: { approved: true, note: 'ok' } });

      const refused = await performElicit(
        mrtrAnswering({ status: 'accept', content: { approved: 'yes', note: 'x'.repeat(30) } }, []),
        'Approve?',
        form as never,
      ).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(InvalidInputError);
      const paths = ((refused as InvalidInputError).validationErrors as Array<{ path: unknown[] }>).map(
        (issue) => issue.path,
      );
      expect(paths).toEqual(expect.arrayContaining([['approved'], ['note']]));
    },
  );

  it('sends a session client the declared schema, and checks its answer the same way', async () => {
    const sent: unknown[] = [];
    const context = new FrontMcpContext({ sessionId: 'session-1', scopeId: 'scope-1' });
    context.setTransport({
      type: 'streamable-http',
      jsonRpcRequestId: 1,
      sendElicitRequest: async (_id: unknown, _message: string, schema: z.ZodType) => {
        sent.push(elicitRequestedSchemaOf(schema));
        return { status: 'accept', content: { approved: false } };
      },
    } as unknown as Parameters<FrontMcpContext['setTransport']>[0]);
    const deps: ElicitHelperDeps = {
      sessionId: 'session-1',
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      tryGetContext: () => context,
      entryName: 'approve',
      entryInput: {},
      elicitationEnabled: true,
    };

    const answer = await performElicit(deps, 'Approve?', approvalForms['arktype'] as never);

    expect(answer).toEqual({ status: 'accept', content: { approved: false } });
    expect(withoutDialect(sent[0] as Record<string, unknown>)).toMatchObject({
      type: 'object',
      required: ['approved'],
    });
  });

  it('refuses a form that is not a flat object, or gives no JSON Schema', () => {
    expect(() => elicitRequestedSchemaOf(elicitFormSchemaOf(type('string')))).toThrow(
      'An elicitation form must describe an object',
    );
    expect(() => elicitRequestedSchemaOf(elicitFormSchemaOf({ address: z.object({ city: z.string() }) }))).toThrow(
      'An elicitation form is flat, as MCP asks: address is an object.',
    );
    expect(() => elicitRequestedSchemaOf(elicitFormSchemaOf(v.object({ approved: v.boolean() })))).toThrow(
      EntrySchemaError,
    );
  });
});
