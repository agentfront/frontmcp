/**
 * The response a flow middleware writes is written after the flow's own handling, so a write that fails mid-response
 * reaches the host's error handler (which closes the response) and is never read as the flow's `next()`.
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
  HttpStreamSchema,
  type FlowPlan,
  type FlowRunOptions,
  type ServerRequest,
} from '../../common';
import type { Scope } from '../../scope/scope.instance';

const streamFlowName = 'test:partial-stream' as const;
const streamPlan = { execute: ['answer'] } as const satisfies FlowPlan<string>;
const streamStateSchema = z.object({});

declare global {
  interface ExtendFlows {
    'test:partial-stream': FlowRunOptions<
      PartialStreamFlow,
      typeof streamPlan,
      typeof httpInputSchema,
      typeof HttpStreamSchema,
      typeof streamStateSchema
    >;
  }
}

async function* partThenNext(): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode('part');
  FlowControl.next();
}

@Flow({
  name: streamFlowName,
  plan: streamPlan,
  inputSchema: httpInputSchema,
  outputSchema: HttpStreamSchema,
  access: 'public',
  middleware: { method: 'GET', path: '/partial-stream' },
})
class PartialStreamFlow extends FlowBase<typeof streamFlowName> {
  @(FlowHooksOf(streamFlowName).Stage('answer'))
  async answer() {
    this.respond({ kind: 'stream', status: 200, contentType: 'text/plain', stream: partThenNext() } as never);
  }
}

describe('the response a flow middleware writes', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'writer', version: '1.0.0' }, apps: [] });
  });

  afterAll(async () => {
    await disposeServers([server]);
  });

  it('hands a write that fails after the first chunk to the host, not to next()', async () => {
    const scope = server.instance.getScopes()[0] as Scope;
    const register = jest.spyOn(scope.providers.getActiveServer(), 'registerMiddleware');
    await scope.registryFlows(PartialStreamFlow);
    const middleware = register.mock.calls.find(([path]) => path === '/partial-stream')?.[1];
    const request = { method: 'GET', path: '/partial-stream', url: '/partial-stream', headers: {}, query: {} };
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      write: jest.fn(),
      end: jest.fn(),
    };
    const next = jest.fn();

    await expect(middleware?.(request as ServerRequest, response as never, next)).rejects.toBeInstanceOf(FlowControl);

    expect(response.write).toHaveBeenCalledTimes(1);
    expect(response.end).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
