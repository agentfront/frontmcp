import { Tool, ToolContext } from '@frontmcp/sdk';

/** A tool that runs only as a task: a client must declare the tasks extension to call it. */
@Tool({
  name: 'nightly-report',
  description: 'Builds the nightly report; runs only as a task',
  inputSchema: {},
  execution: { taskSupport: 'required' },
})
export default class NightlyReportTool extends ToolContext {
  async execute(): Promise<{ built: boolean }> {
    return { built: true };
  }
}
