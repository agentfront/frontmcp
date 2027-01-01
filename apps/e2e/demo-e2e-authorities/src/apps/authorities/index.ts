import { App } from '@frontmcp/sdk';

import AdminRelayAgent from './agents/admin-relay.agent';
import SeatCountAgent from './agents/seat-count.agent';
import TriageAgent from './agents/triage.agent';
import { ForwardTenantPlugin } from './plugins/forward-tenant.plugin';
import SeatRewritePlugin from './plugins/seat-rewrite.plugin';
import TicketHintPlugin from './plugins/ticket-hint.plugin';
import AdminBriefingPrompt from './prompts/admin-briefing.prompt';
import EscalationBriefPrompt from './prompts/escalation-brief.prompt';
import AdminConfigResource from './resources/admin-config.resource';
import PublicInfoResource from './resources/public-info.resource';
import TenantReportRoute from './routes/tenant-report.route';
import ActiveAccountTool from './tools/active-account.tool';
import AdminOnlyTool from './tools/admin-only.tool';
import AuditedExportTool, { AuditedExportGuardRunsTool } from './tools/audited-export.tool';
import CombinatorTool from './tools/combinator.tool';
import EditorOrAdminTool from './tools/editor-or-admin.tool';
import PermissionsTool from './tools/permissions.tool';
import ProfileAdminTool from './tools/profile-admin.tool';
import ProfileMultiTool from './tools/profile-multi.tool';
import PublicTool from './tools/public.tool';
import { OtherRegionReportTool, OtherRegionsSummaryTool } from './tools/region-report.tool';
import TenantHandleTool from './tools/tenant-handle.tool';
import TenantScopedTool from './tools/tenant-scoped.tool';

@App({
  name: 'authorities',
  description: 'Authorities E2E testing tools and resources',
  tools: [
    PublicTool,
    AdminOnlyTool,
    EditorOrAdminTool,
    TenantScopedTool,
    TenantHandleTool,
    ProfileAdminTool,
    ProfileMultiTool,
    PermissionsTool,
    CombinatorTool,
    AuditedExportTool,
    AuditedExportGuardRunsTool,
    OtherRegionReportTool,
    OtherRegionsSummaryTool,
    ActiveAccountTool,
  ],
  agents: [AdminRelayAgent, SeatCountAgent, TriageAgent],
  resources: [AdminConfigResource, PublicInfoResource],
  prompts: [EscalationBriefPrompt, AdminBriefingPrompt],
  routes: [TenantReportRoute],
  plugins: [SeatRewritePlugin, ForwardTenantPlugin, TicketHintPlugin],
})
export class AuthoritiesApp {}
