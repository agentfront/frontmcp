import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type EventAudience, type FrontMcpConfigInput } from '../../common';
import { directAuthInfo } from '../../direct/direct-auth-info';
import { type Scope } from '../../scope/scope.instance';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const PROVIDER = 'https://127.0.0.1:9443';
const PARTNER = 'https://127.0.0.1:9444';

const ledgerClosed = event({
  name: 'ledger.closed',
  payloadSchema: { ledger: z.string() },
  authorities: { attributes: { match: { 'user.sub': 'alice' } } },
} as never);
const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

@App({ id: 'shop', name: 'Shop', events: [ledgerClosed, orderCreated] })
class ShopApp {}

@App({ id: 'orders', name: 'Orders', events: [orderCreated] })
class OrdersApp {}

/** A webhook subscription is served to the owner who subscribed, whatever issuer their claims name. */
describe('the owner of a webhook subscription', () => {
  const scopes: Scope[] = [];

  async function startScope(auth: Record<string, unknown> = {}, config: Record<string, unknown> = {}): Promise<Scope> {
    const { instance } = await createTestFetchServer({
      info: { name: 'event-owners', version: '1.0.0' },
      apps: [ShopApp],
      auth: {
        mode: 'transparent',
        provider: PROVIDER,
        providerConfig: { additionalIssuers: [PARTNER] },
        ...auth,
      },
      authorities: {},
      events: { webhook: { unsafeAllowLocalCallbacks: true } },
      ...config,
    } as unknown as FrontMcpConfigInput);
    const scope = instance.getScopes()[0] as Scope;
    scopes.push(scope);
    const { verifier } = scope.events?.subscriptions as EventSubscriptions;
    jest.spyOn(verifier, 'verify').mockResolvedValue({ outcome: 'verified', verifiedAt: Date.now() });
    return scope;
  }

  const storeOf = (scope: Scope) => (scope.events?.subscriptions as EventSubscriptions).store;

  async function subscribe(scope: Scope, name: string, extra: Record<string, unknown> = {}, iss = 'urn:corp') {
    const params = {
      name,
      arguments: {},
      delivery: { url: 'https://127.0.0.1:9/mcp', secret: generateStandardWebhookSecret() },
    };
    const authInfo = directAuthInfo(scope, { user: { sub: 'alice', iss }, extra }, 'alice-session');
    const request = { method: 'events/subscribe' as const, params };
    const { id } = await scope.runFlowForOutput('events:subscribe', { request, ctx: { authInfo, surface: 'mcp' } });
    return id;
  }

  const publish = async (scope: Scope, name: string, data: Record<string, unknown>, audience?: EventAudience) =>
    (await scope.events?.publisher?.publish(name, data, { audience }))?.matched;

  afterAll(async () => {
    for (const scope of scopes) await scope.dispose();
  });

  it('is the user an in-process client names, with an iss of their own', async () => {
    const scope = await startScope();
    const id = await subscribe(scope, 'ledger.closed');

    expect(await publish(scope, 'ledger.closed', { ledger: 'l-1' }, { sub: 'alice' })).toBe(1);

    // Its access is due to be checked again
    await storeOf(scope).update(id, { lastAuthorizedAt: 0 });
    expect(await publish(scope, 'ledger.closed', { ledger: 'l-2' })).toBe(1);
    expect(await storeOf(scope).get(id)).toBeDefined();
  });

  it('stays in the tenant an in-process client names', async () => {
    const scope = await startScope({ tenant: 'org_id' });
    const id = await subscribe(scope, 'order.created', { tenant: 'acme' });

    expect((await storeOf(scope).get(id))?.subscriber.tenantId).toBe('acme');
    expect(await publish(scope, 'order.created', { orderId: 'o-1' })).toBe(1);
  });

  it('is told from the same subject of another tenant by `audience.tenantId`, on a server without authorities', async () => {
    const scope = await startScope({ tenant: 'org_id' }, { apps: [OrdersApp], authorities: undefined });
    for (const extra of [{ tenant: 'acme' }, { tenant: 'globex' }, {}]) await subscribe(scope, 'order.created', extra);
    const reached = (audience: EventAudience) => publish(scope, 'order.created', { orderId: 'o-2' }, audience);

    expect(await reached({ sub: 'alice' })).toBe(3);
    expect(await reached({ sub: 'alice', tenantId: 'acme' })).toBe(1);
    expect(await reached({ sub: 'alice', tenantId: ['acme', 'globex'] })).toBe(2);
    expect(await reached({ sub: 'alice', tenantId: 'initech' })).toBe(0);
  });
});
