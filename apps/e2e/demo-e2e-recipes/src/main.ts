import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import { connectionSource } from './recipes/connection-source';
import { GithubListIssuesTool, githubProvider } from './recipes/github.recipe';
import { GoogleCalendarUpcomingTool, googleProvider } from './recipes/google-workspace.recipe';
import { notionProvider, NotionSearchTool } from './recipes/notion.recipe';
import { SalesforceFindAccountsTool, salesforceProvider } from './recipes/salesforce.recipe';
import { SlackPostMessageTool, slackProvider } from './recipes/slack.recipe';

@App({
  name: 'recipes',
  tools: [
    GithubListIssuesTool,
    SlackPostMessageTool,
    NotionSearchTool,
    GoogleCalendarUpcomingTool,
    SalesforceFindAccountsTool,
  ],
})
class RecipesApp {}

const idp = process.env['IDP_PROVIDER_URL'] ?? 'http://localhost';

@FrontMcp({
  info: { name: 'Demo E2E Recipes', version: '0.1.0' },
  apps: [RecipesApp],
  logging: { level: LogLevel.Warn },
  http: { port: parseInt(process.env['PORT'] ?? '3121', 10) },
  auth: {
    mode: 'transparent',
    provider: idp,
    providerConfig: { name: 'recipes-idp', dcrEnabled: false },
    expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] ?? idp,
    requiredScopes: [],
    allowAnonymous: false,
  },
  authProvidersVault: {
    providers: [githubProvider, slackProvider, notionProvider, googleProvider, salesforceProvider],
    source: connectionSource,
  },
  elicitation: { enabled: true },
})
export default class Server {}
