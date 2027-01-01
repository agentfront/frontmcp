/** The hooks an app's plugins have on `resources:subscribe` run for that app's resources, as on `resources:read-resource`. */
import 'reflect-metadata';

import { billingImport, lazyServer } from '../../../app/__tests__/lazy-app.fixtures';
import { App, FlowHooksOf, LogLevel, Plugin, Resource, ResourceContext, type FlowCtxOf } from '../../../common';
import type { DirectClient } from '../../../direct/client.types';
import { connect } from '../../../direct/connect';

const seen: string[] = [];

function subscriptionLog(app: string) {
  @Plugin({ name: `${app}-subscription-log` })
  class SubscriptionLogPlugin {
    @(FlowHooksOf('resources:subscribe').Will('subscribe'))
    note(ctx: FlowCtxOf<'resources:subscribe'>) {
      seen.push(`${app}: ${ctx.state.required.input.uri}`);
    }
  }
  return SubscriptionLogPlugin;
}

@Resource({ name: 'queue', uri: 'tickets://queue' })
class QueueResource extends ResourceContext {
  async execute() {
    return 'queue';
  }
}

@Resource({ name: 'stock', uri: 'shop://stock' })
class StockResource extends ResourceContext {
  async execute() {
    return 'stock';
  }
}

@App({ id: 'desk', name: 'Desk', resources: [QueueResource], plugins: [subscriptionLog('desk')] })
class DeskApp {}

@App({ id: 'shop', name: 'Shop', resources: [StockResource], plugins: [subscriptionLog('shop')] })
class ShopApp {}

describe("an app's hooks on resources:subscribe", () => {
  let client: DirectClient | undefined;

  afterEach(async () => {
    await client?.close();
    seen.length = 0;
  });

  it('run for the resources of that app, and those of a server plugin for every resource', async () => {
    client = await connect({
      info: { name: 'subscribe-hooks', version: '1.0.0' },
      apps: [DeskApp, ShopApp],
      plugins: [subscriptionLog('server')],
      logging: { level: LogLevel.Off },
    });

    await client.subscribeResource('tickets://queue');
    expect(seen.splice(0).sort()).toEqual(['desk: tickets://queue', 'server: tickets://queue']);

    await client.subscribeResource('shop://stock');
    expect(seen.sort()).toEqual(['server: shop://stock', 'shop: shop://stock']);
  });

  it('run for a resource of a lazy app, which the first subscription imports', async () => {
    @App({ id: 'billing', name: 'Billing', resources: [StockResource], plugins: [subscriptionLog('billing')] })
    class BillingApp {}
    client = await connect(lazyServer(billingImport({ BillingApp })));

    await client.subscribeResource('shop://stock');

    expect(seen).toEqual(['billing: shop://stock']);
  });

  it('answer LAZY_APP_LOAD_FAILED for a resource of a lazy app that does not load', async () => {
    const { buildManifest } = await import('../../../manifest/build-manifest.js');
    @App({ id: 'billing', name: 'Billing', resources: [StockResource] })
    class BillingApp {}
    const manifest = await buildManifest(lazyServer(billingImport({ BillingApp })));
    const failing = jest.fn(async () => Promise.reject(new Error('no such module')));
    client = await connect(lazyServer(failing, { manifest }));

    await expect(client.subscribeResource('shop://stock')).rejects.toMatchObject({
      data: { code: 'LAZY_APP_LOAD_FAILED' },
    });
  });
});
