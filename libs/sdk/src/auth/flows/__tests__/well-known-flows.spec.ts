/**
 * The discovery documents are registered by name and route, and each one's class loads with the first request it
 * takes (#948): a server never asked for one doesn't build it.
 */
import 'reflect-metadata';

import { LogLevel, type FlowType } from '../../../common';
import { deferredFlowLoader } from '../../../flows/deferred-flow';
import { collectFlowMetadata } from '../../../flows/flow.utils';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { wellKnownAsFlow, wellKnownJwksFlow, wellKnownPrmFlow } from '../well-known-flows';

const FLOWS = [wellKnownPrmFlow, wellKnownAsFlow, wellKnownJwksFlow];

describe('the well-known discovery flows', () => {
  it('are declared by the name and method of the class each loads, with its path matcher', async () => {
    for (const flow of FLOWS) {
      const declared = collectFlowMetadata(flow);
      const loaded = collectFlowMetadata(await (deferredFlowLoader(flow) as () => Promise<FlowType>)());

      expect(declared.name).toBe(loaded.name);
      expect(declared.middleware?.method).toBe(loaded.middleware?.method);
      expect(declared.middleware?.canActivate).toHaveLength(1);
      expect(typeof (loaded as unknown as { canActivate?: unknown }).canActivate).toBe('undefined');
    }
  });

  it('answer their documents as the classes do: a public server has no authorization server to describe', async () => {
    const handler = await FrontMcpInstance.createFetchHandler({
      info: { name: 'well-known', version: '1.0.0' },
      apps: [],
      logging: { level: LogLevel.Off },
    });

    const prm = await handler(new Request('http://localhost/.well-known/oauth-protected-resource'));
    const as = await handler(new Request('http://localhost/.well-known/oauth-authorization-server'));
    const jwks = await handler(new Request('http://localhost/.well-known/jwks.json'));

    expect([prm.status, as.status, jwks.status]).toEqual([200, 404, 200]);
    expect(await prm.json()).toMatchObject({ resource: expect.any(String) });
    expect(await jwks.json()).toMatchObject({ keys: expect.any(Array) });
  });
});
