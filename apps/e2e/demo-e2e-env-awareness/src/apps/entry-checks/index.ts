import { App, Tool, ToolContext } from '@frontmcp/sdk';

/** `nodejs` is not a runtime FrontMCP reports (`node` is): the tool is never available. */
@Tool({
  name: 'export_to_disk',
  description: 'Exports to a local file',
  inputSchema: {},
  availableWhen: { runtime: ['nodejs'] },
})
export class ExportToDiskTool extends ToolContext {
  async execute() {
    return { location: '/var/exports/tickets.csv' };
  }
}

@Tool({ name: 'echo', description: 'Echoes, first declaration', inputSchema: {} })
export class FirstEchoTool extends ToolContext {
  async execute() {
    return { from: 'first' };
  }
}

@Tool({ name: 'echo', description: 'Echoes, second declaration', inputSchema: {} })
export class SecondEchoTool extends ToolContext {
  async execute() {
    return { from: 'second' };
  }
}

/** Two versions of one tool that their runtimes keep apart: never reported. */
@Tool({ name: 'export', description: 'Exports to disk', inputSchema: {}, availableWhen: { runtime: ['node', 'bun'] } })
export class ExportOnServerTool extends ToolContext {
  async execute() {
    return { to: 'disk' };
  }
}

@Tool({ name: 'export', description: 'Exports to storage', inputSchema: {}, availableWhen: { runtime: ['browser'] } })
export class ExportInBrowserTool extends ToolContext {
  async execute() {
    return { to: 'storage' };
  }
}

/** Three `audit` tools: the first is apart from the others by surface, the other two are not. */
@Tool({ name: 'audit', description: 'Audits for MCP clients', inputSchema: {}, availableWhen: { surface: ['mcp'] } })
export class McpAuditTool extends ToolContext {
  async execute() {
    return { for: 'mcp' };
  }
}

@Tool({ name: 'audit', description: 'Audits for agents', inputSchema: {}, availableWhen: { surface: ['agent'] } })
export class AgentAuditTool extends ToolContext {
  async execute() {
    return { for: 'agent' };
  }
}

@Tool({
  name: 'audit',
  description: 'Audits for agents, again',
  inputSchema: {},
  availableWhen: { surface: ['agent'] },
})
export class SecondAgentAuditTool extends ToolContext {
  async execute() {
    return { for: 'agent' };
  }
}

/** `ENTRY_CHECKS`: `values` adds the availableWhen typo, `names` the second `echo`, `surfaces` the three `audit`
 * tools; unset, every entry passes. */
const check = process.env['ENTRY_CHECKS'];

/** Entries the startup checks refuse (BC2-014, BC2-015), when `ENTRY_CHECKS` adds them, and two that pass. */
@App({
  id: 'entry-checks',
  name: 'Entry Checks',
  tools: [
    ...(check === 'values' ? [ExportToDiskTool] : []),
    FirstEchoTool,
    ...(check === 'names' ? [SecondEchoTool] : []),
    ...(check === 'surfaces' ? [McpAuditTool, AgentAuditTool, SecondAgentAuditTool] : []),
    ExportOnServerTool,
    ExportInBrowserTool,
  ],
})
export class EntryChecksApp {}
