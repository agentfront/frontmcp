import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** For the settings page only: listed and callable only on a client that renders MCP Apps pages. */
@Tool({
  name: 'settings_panel_save',
  description: 'Saves the settings page',
  inputSchema: {},
  outputSchema: { saved: z.boolean() },
  _meta: { ui: { visibility: ['app'] } },
})
export default class SettingsPanelSaveTool extends ToolContext {
  async execute() {
    return { saved: true };
  }
}
