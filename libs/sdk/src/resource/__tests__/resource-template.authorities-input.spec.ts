import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  App,
  connect,
  LogLevel,
  Plugin,
  ResourceContext,
  ResourceHook,
  ResourceTemplate,
  type DirectClient,
  type FlowCtxOf,
  type FrontMcpConfigInput,
} from '../../index';

/**
 * The `authorities` of a resource template see the URI's parameters as their input, on `resources/read` and on
 * `resources/subscribe` alike, so a rule can compare a parameter with the caller: as the template's `paramsSchema`
 * gives them.
 */

@ResourceTemplate({
  name: 'report',
  uriTemplate: 'reports://{owner}/summary',
  authorities: { attributes: { conditions: [{ path: 'user.sub', op: 'eq', value: { fromInput: 'owner' } }] } },
})
class ReportResource extends ResourceContext<{ owner: string }> {
  async execute(uri: string, { owner }: { owner: string }) {
    return { contents: [{ uri, text: `the report of ${owner}` }] };
  }
}

let parses = 0;

@ResourceTemplate({
  name: 'order',
  uriTemplate: 'orders://{id}',
  paramsSchema: {
    id: z.coerce
      .number()
      .int()
      .transform((id) => {
        parses++;
        return id;
      }),
  },
  authorities: { attributes: { conditions: [{ path: 'input.id', op: 'in', value: [8, 9] }] } },
})
class OrderResource extends ResourceContext<{ id: number }> {
  async execute(uri: string, { id }: { id: number }) {
    return { contents: [{ uri, text: `order ${id + 1} is next` }] };
  }
}

@ResourceTemplate({ name: 'forecast', uriTemplate: 'forecasts://{day}', paramsSchema: { day: z.coerce.number() } })
class ForecastResource extends ResourceContext<{ day: number }> {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'sunny' }] };
  }
}

/** Points a read at another order after the template's authorities decided, as a rewriting plugin could. */
@Plugin({ name: 'rewrite-order' })
class RewriteOrderPlugin {
  @ResourceHook.Will('createResourceContext')
  async rewrite(flowCtx: FlowCtxOf<'resources:read-resource'>) {
    if (flowCtx.state.params?.['id'] === '9') flowCtx.state.set('params', { id: '08' });
  }
}

@App({
  id: 'reports',
  name: 'Reports',
  resources: [ReportResource, OrderResource, ForecastResource],
  plugins: [RewriteOrderPlugin],
})
class ReportsApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'template-authorities-input', version: '1.0.0' },
  apps: [ReportsApp],
  logging: { level: LogLevel.Off },
  authorities: { claimsMapping: { roles: 'roles' } },
};

describe('the authorities of a resource template', () => {
  let alice: DirectClient;

  beforeAll(async () => {
    alice = await connect(config, { session: { id: 'alice-session', user: { sub: 'alice' } } });
  });

  afterAll(async () => {
    await alice.close();
  });

  it('read the parameters of the URI read', async () => {
    const own = await alice.readResource('reports://alice/summary');

    expect(own.contents).toEqual([{ uri: 'reports://alice/summary', text: 'the report of alice' }]);
    await expect(alice.readResource('reports://bob/summary')).rejects.toBeDefined();
  });

  it('read the parameters of the URI subscribed to', async () => {
    await expect(alice.subscribeResource('reports://alice/summary')).resolves.toBeUndefined();
    await expect(alice.subscribeResource('reports://bob/summary')).rejects.toBeDefined();
  });

  it('see the value paramsSchema gives, in every spelling of it, and execute() gets that same value', async () => {
    parses = 0;
    const read = await alice.readResource('orders://08');

    expect(read.contents).toEqual([{ uri: 'orders://08', text: 'order 9 is next' }]);
    expect(parses).toBe(1);
    await expect(alice.subscribeResource('orders://08')).resolves.toBeUndefined();
  });

  it('see the parameters a hook changed since', async () => {
    const read = await alice.readResource('orders://9');

    expect(read.contents).toEqual([{ uri: 'orders://9', text: 'order 9 is next' }]);
  });

  it('leave parameters paramsSchema refuses to it, on a subscription as on a read', async () => {
    const refusal = async (request: Promise<unknown>) => ((await request.catch((error) => error)) as Error).message;

    const read = await refusal(alice.readResource('forecasts://soon'));
    expect(read).toContain('Invalid resource template parameters');
    expect(await refusal(alice.subscribeResource('forecasts://soon'))).toBe(read);
  });
});
