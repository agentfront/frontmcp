import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** Runs two CodeCall scripts in one request: it lists user-4's activities, then logs `marker` and asks to deploy. */
@Tool({
  name: 'deploys-checked',
  description: "Read user-4's activities, then log a note and ask to deploy, through codecall.execute",
  inputSchema: { marker: z.string() },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
export default class DeploysCheckedTool extends ToolContext {
  async execute({ marker }: { marker: string }): Promise<{ read: unknown; deploy: unknown }> {
    const read = await this.callTool('codecall.execute', {
      script: "return (await callTool('activities-list', { userId: 'user-4' })).activities.length;",
    });
    const deploy = await this.callTool('codecall.execute', {
      script:
        `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker}' });\n` +
        `return await callTool('deploys-confirm', {});`,
    });
    return { read: read.structuredContent, deploy: deploy.structuredContent };
  }
}
