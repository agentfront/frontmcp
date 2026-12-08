import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';

import { App, LogLevel, Plugin, Tool, ToolContext, type ScopeEntry } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { registeredToolOwner } from '../registered-tool-owner';

function toolNamed(name: string) {
  @Tool({ name, inputSchema: {} })
  class NamedTool extends ToolContext {
    async execute() {
      return { name };
    }
  }
  return NamedTool;
}

@Tool({ name: 'check_consent', inputSchema: {} })
class CheckConsentTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('consent-check');
    return { token: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
  }
}

@Plugin({ name: 'audit', tools: [toolNamed('audit_log')] })
class AuditPlugin {}

@App({ id: 'billing', name: 'Billing', tools: [toolNamed('refund'), CheckConsentTool], plugins: [AuditPlugin] })
class BillingApp {}

@App({ id: 'billing.eu', name: 'Billing EU', tools: [toolNamed('charge')] })
class BillingEuApp {}

/** Asks its vault which app a consent to `billing.eu.charge` counts for, in an entry that knows no app. */
const consentCheck: CredentialProviderConfig = {
  name: 'consent-check',
  scope: 'global',
  loading: 'lazy',
  factory: async ({ vault }) => {
    const entry = await vault.create({
      userSub: 'user',
      clientId: 'client',
      consent: {
        enabled: true,
        selectedToolIds: ['billing.eu.charge'],
        availableToolIds: ['billing.eu.charge'],
        consentedAt: Date.now(),
        version: '1.0',
      },
    });
    const billing = await vault.shouldStoreCredential(entry.id, 'billing');
    const billingEu = await vault.shouldStoreCredential(entry.id, 'billing.eu');
    return { type: 'bearer', token: `billing=${billing};billing.eu=${billingEu}` };
  },
};

describe('the registered owner of a consented tool', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'registered-tool-owner', version: '1.0.0' },
      apps: [BillingApp, BillingEuApp],
      logging: { level: LogLevel.Off },
      authProvidersVault: { redactToolResults: false, providers: [consentCheck] },
    } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
  });

  afterAll(async () => {
    await server.dispose();
  });

  it("gives the vault of a server's credential factories the app that registered the tool", async () => {
    const result = await server.callTool('check_consent', {});

    expect(result.structuredContent).toEqual({ token: 'billing=false;billing.eu=true' });
  });

  it("answers a tool's app by its full name or its own name, and a plugin's tool as its app's", async () => {
    const ownerOf = registeredToolOwner(() => server.scope);

    expect(ownerOf('billing.eu.charge')).toBe('billing.eu');
    expect(ownerOf('billing.refund')).toBe('billing');
    expect(ownerOf('refund')).toBe('billing');
    expect(ownerOf('audit.audit_log')).toBe('billing');
    expect(ownerOf('billing:refund')).toBeUndefined();
    expect(ownerOf('no_such_tool')).toBeUndefined();
  });
});
