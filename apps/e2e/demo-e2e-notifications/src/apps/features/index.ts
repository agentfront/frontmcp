import { App } from '@frontmcp/sdk';

import { CallAuditPlugin } from './plugins/call-audit.plugin';
import AuditCallsTool from './tools/audit-calls.tool';
import InvoiceListTool from './tools/invoice-list.tool';
import ReviewListTool from './tools/review-list.tool';
import SettingsPanelSaveTool from './tools/settings-panel-save.tool';
import SettingsSetTool from './tools/settings-set.tool';

@App({
  name: 'features',
  description: 'Features turned on and off in a settings file while sessions are live',
  tools: [ReviewListTool, InvoiceListTool, SettingsSetTool, SettingsPanelSaveTool, AuditCallsTool],
  plugins: [CallAuditPlugin],
})
export class FeaturesApp {}
