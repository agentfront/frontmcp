import 'reflect-metadata';

import { ReportTool as SupportReportTool } from '@support/report.tool';

import { App, FrontMcp } from '@frontmcp/sdk';

import { ReportTool as SalesReportTool } from './sales/report.tool';
import { makeCounterTool } from './shared/make-counter-tool';
import { WelcomeTool } from './support/welcome.tool';

@App({
  id: 'sales',
  name: 'sales',
  tools: [SalesReportTool, makeCounterTool('count_orders', './src/shared/counter.widget.tsx')],
})
class SalesApp {}

@App({
  id: 'support',
  name: 'support',
  tools: [SupportReportTool, WelcomeTool, makeCounterTool('count_tickets', 'src/shared/counter.widget.tsx')],
})
class SupportApp {}

@FrontMcp({
  info: { name: 'cf-worker-files-fixture', version: '1.0.0' },
  apps: [SalesApp, SupportApp],
  auth: { mode: 'public' },
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
})
class CfWorkerFilesServer {}

export default CfWorkerFilesServer;
