import * as v from 'valibot';

import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'round-temp',
  description: 'Reports a temperature; its Valibot output schema rounds it asynchronously',
  inputSchema: {},
  outputSchema: v.objectAsync({
    temp: v.pipeAsync(
      v.number(),
      v.transformAsync(async (temp) => Math.round(temp)),
    ),
  }),
  outputJsonSchema: { type: 'object', properties: { temp: { type: 'number' } }, required: ['temp'] },
})
export default class RoundTempTool extends ToolContext {
  async execute() {
    return { temp: 20.6 };
  }
}
