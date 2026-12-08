import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** Runs two CodeCall scripts in one request: one logs `marker` for user-4 and ends, the next asks to deploy. */
@Tool({
  name: 'deploys-logged',
  description: 'Log a note for user-4, then ask to deploy, each in its own codecall.execute',
  inputSchema: { marker: z.string() },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
export default class DeploysLoggedTool extends ToolContext {
  async execute({ marker }: { marker: string }): Promise<{ log: unknown; deploy: unknown }> {
    const log = await this.callTool('codecall.execute', {
      script: `return await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker}' });`,
    });
    const deploy = await this.callTool('codecall.execute', { script: "return await callTool('deploys-confirm', {});" });
    return { log: log.structuredContent, deploy: deploy.structuredContent };
  }
}
