import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'region-report',
  description: 'Reports on one region, which a client on protocol 2026-07-28 also sends as the header Mcp-Param-Region',
  inputSchema: { region: z.string().meta({ 'x-mcp-header': 'Region' }) },
})
export default class RegionReportTool extends ToolContext {
  async execute({ region }: { region: string }) {
    return { region };
  }
}
