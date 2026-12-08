import * as v from 'valibot';

import { Agent, AgentContext } from '@frontmcp/sdk';

const idleModel = { completion: async () => ({ content: 'done', finishReason: 'stop' as const }) };

/** Its schema adds a seat on each parse, so a second parse of the parsed arguments would add another one. */
@Agent({
  name: 'seat-count',
  description: 'Reports a seat count its Valibot schema raises by one',
  inputSchema: v.objectAsync({
    seats: v.pipeAsync(
      v.number(),
      v.transformAsync(async (seats) => seats + 1),
    ),
  }),
  inputJsonSchema: { type: 'object', properties: { seats: { type: 'number' } }, required: ['seats'] },
  llm: { adapter: idleModel },
  authorities: { attributes: { conditions: [{ path: 'input.seats', op: 'neq', value: 3 }] } },
})
export default class SeatCountAgent extends AgentContext {
  override async execute(input: { seats: number }) {
    return { seats: input.seats };
  }
}
