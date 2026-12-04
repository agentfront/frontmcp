import { App } from '@frontmcp/sdk';

import DebugContextPrompt from './prompts/debug-context.prompt';
import { AppConfigProvider } from './providers/app-config.provider';
import { lifecycleProbeProvider } from './providers/lifecycle-probe.provider';
import { RequestLoggerProvider } from './providers/request-logger.provider';
import { requestStampProvider } from './providers/request-stamp.provider';
import { deskSettingsProvider, slaPolicyProvider } from './providers/sla-policy.provider';
import AppConfigResource from './resources/app-config.resource';
import GetAppInfoTool from './tools/get-app-info.tool';
import GetRequestInfoTool from './tools/get-request-info.tool';
import { GetRequestStampTool, GetSlaPolicyTool } from './tools/provider-wiring.tools';
import ReadGithubCredentialTool from './tools/read-github-credential.tool';

@App({
  name: 'config',
  providers: [
    AppConfigProvider,
    RequestLoggerProvider,
    lifecycleProbeProvider,
    requestStampProvider,
    deskSettingsProvider,
    slaPolicyProvider,
  ],
  tools: [GetAppInfoTool, GetRequestInfoTool, ReadGithubCredentialTool, GetRequestStampTool, GetSlaPolicyTool],
  resources: [AppConfigResource],
  prompts: [DebugContextPrompt],
})
export class ConfigApp {}
