/**
 * A protocol error from `connect()`'s client carries the "MCP error <code>: " prefix once. The server sends the
 * message with the prefix and the protocol client adds it again, so a failed read read
 * `MCP error -32603: MCP error -32603: Resource "demo://broken" read failed: boom`.
 */
import 'reflect-metadata';

import { Prompt, PromptContext, Resource, ResourceContext } from '../../common';
import { MASKED_ERROR_HINT } from '../../errors/mcp.error';
import type { DirectClient } from '../client.types';
import { create } from '../create';
import type { DirectMcpServer } from '../direct.types';

@Resource({ name: 'broken', uri: 'demo://broken' })
class BrokenResource extends ResourceContext {
  async execute(): Promise<never> {
    throw new Error('boom');
  }
}

@Prompt({ name: 'broken_prompt', arguments: [] })
class BrokenPrompt extends PromptContext {
  async execute(): Promise<never> {
    throw new Error('pboom');
  }
}

describe('protocol errors through create().connect()', () => {
  let server: DirectMcpServer;
  let client: DirectClient;

  beforeAll(async () => {
    server = await create({
      info: { name: 'direct-error-prefix', version: '1.0.0' },
      resources: [BrokenResource],
      prompts: [BrokenPrompt],
    });
    client = await server.connect();
  });

  afterAll(async () => {
    await client.close();
    await server.dispose();
  });

  const failure = (run: () => Promise<unknown>) =>
    run().then(
      () => {
        throw new Error('expected the request to fail');
      },
      (error: Error & { code?: number }) => error,
    );

  it('carry the prefix once for a resource and a prompt', async () => {
    const resource = await failure(() => client.readResource('demo://broken'));
    const prompt = await failure(() => client.getPrompt('broken_prompt'));

    // Outside production a masked error reads its own message, with the hint to use ToolError
    expect(resource.message).toBe(`MCP error -32603: Resource "demo://broken" read failed: boom\n${MASKED_ERROR_HINT}`);
    expect(prompt.message).toBe(`MCP error -32603: Prompt execution failed: pboom\n${MASKED_ERROR_HINT}`);
    expect(prompt.code).toBe(-32603);
  });

  it('carry the prefix once for an error with its own code', async () => {
    const missing = await failure(() => client.readResource('demo://missing'));

    expect(missing.message).toBe('MCP error -32002: Resource not found: demo://missing');
    expect(missing.code).toBe(-32002);
  });
});
