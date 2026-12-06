import { App, FrontMcpInstance, LogLevel, Resource, ResourceContext, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'ci_status', description: 'The CI status of the main branch', inputSchema: {} })
class CiStatusTool extends ToolContext {
  async execute() {
    return 'green';
  }
}

@App({ id: 'ci', name: 'CI', tools: [CiStatusTool] })
class CiApp {}

let ciServer: ReturnType<typeof FrontMcpInstance.createDirect> | undefined;

/** Reads the build status from an in-process CI server with a direct call, its own request in any session's mode. */
@Resource({
  uri: 'status://build',
  name: 'Build Status',
  description: "The main branch's CI status, from the CI server",
  mimeType: 'application/json',
})
export class BuildStatusResource extends ResourceContext<Record<string, never>, { ci: unknown }> {
  async execute(): Promise<{ ci: unknown }> {
    ciServer ??= FrontMcpInstance.createDirect({
      info: { name: 'ci', version: '1.0.0' },
      apps: [CiApp],
      logging: { level: LogLevel.Off },
    });
    const result = await (await ciServer).callTool('ci_status', {});
    return { ci: result.content };
  }
}
