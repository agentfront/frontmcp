import { z } from '@frontmcp/lazy-zod';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'write-lines',
  description: 'Write log lines, each with long texts',
  inputSchema: { from: z.number(), lines: z.number(), texts: z.number(), characters: z.number() },
})
class WriteLinesTool extends ToolContext {
  async execute({
    from,
    lines,
    texts,
    characters,
  }: {
    from: number;
    lines: number;
    texts: number;
    characters: number;
  }) {
    const attributes = Object.fromEntries(
      Array.from({ length: texts }, (_, index) => [`text${index}`, 'x'.repeat(characters)]),
    );
    for (let line = from; line < from + lines; line++) this.logger.warn(`line-${line}`, attributes);
    return { written: lines };
  }
}

@Tool({
  name: 'write-sparse-line',
  description: 'Write a log line with many attributes that have no value, a text and a very large integer',
  inputSchema: {},
})
class WriteSparseLineTool extends ToolContext {
  async execute() {
    const empty = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`empty${index}`, null]));
    this.logger.warn('sparse', { ...empty, order: 'A-17', count: 10n ** 40_000n });
    return { written: 1 };
  }
}

/** Writes log lines of any size, for the limits of a log export. */
@App({ id: 'log-export', name: 'Log Export', tools: [WriteLinesTool, WriteSparseLineTool] })
export class LogExportApp {}
