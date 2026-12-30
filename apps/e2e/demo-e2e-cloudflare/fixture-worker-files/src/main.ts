import 'reflect-metadata';

import { ReportTool as SupportReportTool } from '@support/report.tool';

import { App, FrontMcp, skillDir } from '@frontmcp/sdk';

import { ReportTool as SalesReportTool } from './sales/report.tool';
import { makeCounterTool } from './shared/make-counter-tool';
import { reviewNotesSkill } from './skills/review-notes/notes.skill';
import { ReviewSkill } from './skills/review/review.skill';
import { WelcomeTool } from './support/welcome.tool';

const handbookSkill = await skillDir('./skills/handbook');

@App({
  id: 'sales',
  name: 'sales',
  tools: [SalesReportTool, makeCounterTool('count_orders', './src/shared/counter.widget.tsx')],
  skills: [ReviewSkill, reviewNotesSkill, handbookSkill],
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
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    requireEmail: false,
    login: { unverified: true },
    ui: { login: './auth/sign-in.tsx' },
  },
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  skillsConfig: { tool: true },
})
class CfWorkerFilesServer {}

export default CfWorkerFilesServer;
