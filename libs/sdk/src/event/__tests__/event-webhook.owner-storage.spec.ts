/**
 * What a tool keeps for its caller is found again by a tool that an event calls for that caller's webhook subscription:
 * for the subject alone, and qualified by an additional issuer, by a tenant, or both.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import { App, event, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const PROVIDER = 'https://a.example.com';
const ADDITIONAL = 'https://b.example.com';

interface Caller {
  iss: string;
  sub: string;
  org?: string;
  employee: string;
}

/** Four callers with one subject; every token carries a user id for `claimsMapping`. */
const callers: Record<string, Caller> = {
  'of-the-provider': { iss: PROVIDER, sub: 'alice', employee: 'E-1' },
  'of-another-issuer': { iss: ADDITIONAL, sub: 'alice', employee: 'E-2' },
  'of-a-tenant': { iss: PROVIDER, sub: 'alice', org: 'acme', employee: 'E-3' },
  'of-another-issuer-and-a-tenant': { iss: ADDITIONAL, sub: 'alice', org: 'acme', employee: 'E-4' },
};
const names = Object.keys(callers);
const publisher: Caller = { iss: PROVIDER, sub: 'publisher', employee: 'E-9' };

const lazy = { loading: 'lazy', factory: async () => null } as const;
const providers: CredentialProviderConfig[] = [
  { name: 'crm', scope: 'user', ...lazy },
  { name: 'desk', scope: 'session', ...lazy },
];

@Tool({ name: 'keep_note', inputSchema: { note: z.string() } })
class KeepNoteTool extends ToolContext {
  async execute({ note }: { note: string }) {
    for (const { name } of providers) {
      await this.authProviders.set(name, { type: 'api_key', key: note, headerName: 'X-Note' });
    }
    return { kept: true };
  }
}

@Tool({ name: 'kept_notes', inputSchema: {} })
class KeptNotesTool extends ToolContext {
  async execute() {
    const notes: Record<string, string> = {};
    for (const { name } of providers) {
      const credential = (await this.authProviders.get(name))?.credential;
      notes[name] = credential?.type === 'api_key' ? credential.key : 'none';
    }
    return notes;
  }
}

const digestSent = event({
  name: 'digest.sent',
  payloadSchema: z.object({ notes: z.record(z.string(), z.string()) }),
  async transform(occurrence) {
    const { structuredContent } = await this.callTool('kept_notes', {});
    return { ...occurrence, data: { notes: structuredContent as Record<string, string> } };
  },
});

@Tool({ name: 'send_digest', inputSchema: {} })
class SendDigestTool extends ToolContext {
  async execute() {
    const { matched } = await this.events.publish(digestSent, { notes: {} });
    return { matched };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [KeepNoteTool, KeptNotesTool, SendDigestTool], events: [digestSent] })
class DeskApp {}

describe('a tool an event calls for a webhook subscription', () => {
  let host: WebhookHost;
  let server: TestFetchServer;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

  const store = () => ((server.instance.getScopes()[0] as Scope).events?.subscriptions as EventSubscriptions).store;

  async function ask({ iss, sub, ...claims }: Caller, method: string, params: Record<string, unknown>) {
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(iss)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    const { message } = await rpc20260728(server.handler, method, params, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(message.error).toBeUndefined();
    expect(message.result?.['isError']).not.toBe(true);
    return message.result?.['structuredContent'];
  }

  const call = (caller: Caller, name: string, args: Record<string, unknown> = {}) =>
    ask(caller, 'tools/call', { name, arguments: args });

  beforeAll(async () => {
    host = await startWebhookHost();
    const keys = await generateKeyPair('RS256');
    privateKey = keys.privateKey;
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    server = await createTestFetchServer({
      info: { name: 'digests', version: '1.0.0' },
      apps: [DeskApp],
      auth: {
        mode: 'transparent',
        provider: PROVIDER,
        providerConfig: { jwks: { keys: [jwk] }, additionalIssuers: [ADDITIONAL] },
        requireAudience: false,
        tenant: 'org',
        tenantRequired: false,
        issuerTenants: { [ADDITIONAL]: ['acme'] },
      },
      authorities: { claimsMapping: { userId: 'employee' } },
      authProvidersVault: { redactToolResults: false, providers },
      events: { webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] } },
    } as FrontMcpConfigInput);
    for (const [name, caller] of Object.entries(callers)) {
      await call(caller, 'keep_note', { note: `the note ${name}` });
      const delivery = { mode: 'webhook', url: host.urlOf(name), secret: generateStandardWebhookSecret() };
      await ask(caller, 'events/subscribe', { name: 'digest.sent', delivery });
    }
  });

  beforeEach(() => {
    host.received.length = 0;
  });

  afterAll(async () => {
    await disposeServers([server]);
    await host.close();
  });

  /** The notes each subscriber was delivered. */
  async function digests(): Promise<Record<string, unknown>> {
    await call(publisher, 'send_digest');
    await host.holds(names.length);
    return Object.fromEntries(host.received.map(({ subscriber, body }) => [subscriber, body.data?.['notes']]));
  }

  const ownNotes = Object.fromEntries(
    names.map((name) => [name, { crm: `the note ${name}`, desk: `the note ${name}` }]),
  );

  it('finds what a tool kept in a request of the subscriber', async () => {
    for (const [name, caller] of Object.entries(callers)) {
      expect(await call(caller, 'kept_notes')).toEqual(ownNotes[name]);
    }

    expect(await digests()).toEqual(ownNotes);
  });

  it('finds it for a subscription stored without `owner` too', async () => {
    for (const { owner: _owner, ...record } of await store().listByEvent('digest.sent')) await store().upsert(record);

    expect(await digests()).toEqual(ownNotes);
  });
});
