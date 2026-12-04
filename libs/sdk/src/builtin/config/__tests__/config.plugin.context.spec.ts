/**
 * `this.config` is a getter of `ExecutionContextBase` itself: installing `ConfigPlugin` serves it without a
 * warning that the property already exists.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import ConfigPlugin from '../config.plugin';

describe('ConfigPlugin context property', () => {
  afterEach(() => {
    delete process.env['DESK_GREETING'];
    jest.restoreAllMocks();
  });

  it('serves this.config in a tool, without a warning about the existing property', async () => {
    process.env['DESK_GREETING'] = 'hello';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    @Tool({ name: 'greeting', inputSchema: {} })
    class GreetingTool extends ToolContext {
      async execute() {
        return this.config.get('DESK_GREETING' as never);
      }
    }

    @App({ id: 'desk', name: 'Desk', tools: [GreetingTool], plugins: [ConfigPlugin.init({ loadEnv: false })] })
    class DeskApp {}

    const server = await FrontMcpInstance.createDirect({
      info: { name: 'help-desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });

    try {
      const result = await server.callTool('greeting', {});
      expect(JSON.stringify(result)).toContain('hello');
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("Context property 'config' already exists"));
    } finally {
      await server.dispose();
    }
  });
});
