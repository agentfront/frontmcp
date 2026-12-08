import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'ping', description: 'Answers pong', inputSchema: {} })
export default class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}
