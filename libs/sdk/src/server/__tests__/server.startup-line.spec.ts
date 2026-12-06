/**
 * The line saying where the server listens (`MCP HTTP (…) on …`) goes through the SDK's logger, so
 * `logging.level: LogLevel.Off` keeps it out of the output like every other startup message.
 */
import 'reflect-metadata';

import { App, frontMcpMetadataSchema, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'demo', name: 'Demo', tools: [PingTool] })
class DemoApp {}

/** Everything the console printed while a server on port 0 started and shut down. */
async function printedWhileServing(level: LogLevel): Promise<string> {
  const printed: unknown[][] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(args)),
  );
  try {
    const instance = new FrontMcpInstance(
      frontMcpMetadataSchema.parse({
        info: { name: 'startup-line', version: '1.0.0' },
        apps: [DemoApp],
        logging: { level },
        http: { port: 0 },
      }),
    );
    await instance.ready;
    await instance.start();
    await instance.shutdown();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return printed.map((args) => args.map(String).join(' ')).join('\n');
}

describe('the server startup line', () => {
  it('is not printed with logging off', async () => {
    expect(await printedWhileServing(LogLevel.Off)).not.toContain('MCP HTTP');
  });

  it('is logged at info level otherwise', async () => {
    expect(await printedWhileServing(LogLevel.Info)).toMatch(/INFO.*MCP HTTP \(node:http\) on 127\.0\.0\.1:\d+/);
  });
});
