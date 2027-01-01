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

/** Writes log lines of any size, for the limits of a log export. */
@App({ id: 'log-export', name: 'Log Export', tools: [WriteLinesTool] })
export class LogExportApp {}
