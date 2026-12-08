import { toStandardJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'search-text',
  description: 'Searches for a text; its Valibot schema turns the query object into the text',
  inputSchema: toStandardJsonSchema(
    v.object({
      query: v.pipe(
        v.object({ text: v.string() }),
        v.transform(({ text }) => text),
      ),
    }),
  ),
  input: { undeclaredKeys: 'fail' },
})
export default class SearchTextTool extends ToolContext {
  async execute(input: { query: string }) {
    return { searched: input.query };
  }
}
