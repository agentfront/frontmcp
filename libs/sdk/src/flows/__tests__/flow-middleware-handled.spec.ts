/**
 * A flow that answers as JSON-RPC (the MCP endpoint's) stops at `handled()`: the response a hook or stage wrote
 * itself is the answer, and the request is never passed on to the next middleware. `next()` still passes it on.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  httpInputSchema,
  httpOutputSchema,
  type FlowPlan,
  type FlowRunOptions,
  type ServerRequest,
} from '../../common';
import type { Scope } from '../../scope/scope.instance';

const handledFlowName = 'test:json-rpc-handled' as const;
const handledPlan = { execute: ['answer'] } as const satisfies FlowPlan<string>;
const handledStateSchema = z.object({});

declare global {
  interface ExtendFlows {
    'test:json-rpc-handled': FlowRunOptions<
      JsonRpcHandledFlow,
      typeof handledPlan,
      typeof httpInputSchema,
      typeof httpOutputSchema,
      typeof handledStateSchema
    >;
  }
}

@Flow({
  name: handledFlowName,
  plan: handledPlan,
  inputSchema: httpInputSchema,
  outputSchema: httpOutputSchema,
  access: 'public',
  middleware: { method: 'GET', path: '/json-rpc-handled' },
})
class JsonRpcHandledFlow extends FlowBase<typeof handledFlowName> {
  static override readonly answersAsJsonRpc = true;

  @(FlowHooksOf(handledFlowName).Stage('answer'))
  async answer() {
    const request = this.rawInput.request as ServerRequest;
    if (request.headers['x-pass-on'] === 'yes') FlowControl.next();
    FlowControl.handled();
  }
}

describe('a JSON-RPC flow middleware stopped by handled()', () => {
  let server: TestFetchServer;
  let middleware: (request: ServerRequest, response: never, next: () => void) => Promise<void>;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'handled', version: '1.0.0' }, apps: [] });
    const scope = server.instance.getScopes()[0] as Scope;
    const register = jest.spyOn(scope.providers.getActiveServer(), 'registerMiddleware');
    await scope.registryFlows(JsonRpcHandledFlow);
    const registered = register.mock.calls.find(([path]) => path === '/json-rpc-handled')?.[1];
    if (!registered) throw new Error('the flow registered no middleware');
    middleware = registered as typeof middleware;
  });

  afterAll(async () => {
    await disposeServers([server]);
  });

  const requestWith = (headers: Record<string, string>) =>
    ({ method: 'GET', path: '/json-rpc-handled', url: '/json-rpc-handled', headers, query: {} }) as ServerRequest;
  const responseStub = () => ({
    setHeader: jest.fn(),
    status: jest.fn().mockReturnThis(),
    write: jest.fn(),
    end: jest.fn(),
  });

  it('writes nothing more and never calls next()', async () => {
    const response = responseStub();
    const next = jest.fn();

    await middleware(requestWith({}), response as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
  });

  it('still passes the request on for next()', async () => {
    const response = responseStub();
    const next = jest.fn();

    await middleware(requestWith({ 'x-pass-on': 'yes' }), response as never, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(response.end).not.toHaveBeenCalled();
  });
});
