import 'reflect-metadata';

import { App, LogLevel, ResourceContext, ResourceTemplate, type FrontMcpConfigInput } from '../../common';
import { connect } from '../../direct';
import type { DirectClient } from '../../direct/client.types';

/**
 * The `authorities` of a resource template see the URI's parameters as their input, on `resources/read` and on
 * `resources/subscribe` alike, so a rule can compare a parameter with the caller.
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

@App({ id: 'reports', name: 'Reports', resources: [ReportResource] })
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
});
