import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'sync-issues', inputSchema: {} })
export class SyncIssuesTool extends ToolContext {
  async execute() {
    const token: string = await this.orchestration.getToken('github');
    const authorized: boolean = this.orchestration.isAppAuthorized('desk');
    await this.secureStore.set('desk.region', 'eu');
    const keys: string[] = await this.secureStore.list();
    const credential = await this.credentials.get('desk');
    // @ts-expect-error a provider is named by a string
    await this.orchestration.getToken(1);
    return { hasToken: token.length > 0, authorized, keys, connected: credential !== undefined };
  }
}

@App({ name: 'Issues', tools: [SyncIssuesTool] })
export class IssuesApp {}

@FrontMcp({
  info: { name: 'auth-accessors', version: '1.0.0' },
  apps: [IssuesApp],
  auth: { mode: 'local', allowDefaultPublic: true },
})
export class AuthAccessorsServer {}
