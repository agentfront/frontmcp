import { fileInput, Tool, ToolContext, type FileInput } from '@frontmcp/sdk';

import { recordRun } from '../runs';

@Tool({
  name: 'count_lines',
  description: 'Counts the lines of a text or CSV file',
  inputSchema: { file: fileInput({ accept: ['text/plain', 'text/csv', '.csv', '.txt'] }) },
  annotations: { title: 'Count lines', readOnlyHint: true, idempotentHint: true },
})
export default class CountLinesTool extends ToolContext {
  async execute(input: { file: FileInput }) {
    const text = await this.files.get(input.file).text();
    recordRun('count_lines');
    return { lines: text.length === 0 ? 0 : text.split('\n').length };
  }
}
