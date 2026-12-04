/**
 * `llm` takes a DI token. `AgentLlmConfig` types it as `Token`, which includes a provider class,
 * but `@Agent` refused a class (only a symbol passed its schema), so `llm: MyAdapter` with
 * `providers: [MyAdapter]` failed when the class was decorated.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { Agent, AgentContext, App, frontMcpAgentMetadataSchema, Provider } from '../../common';

@Provider({ name: 'class-token-llm' })
class ClassTokenLlm {
  async completion() {
    return { content: 'answered by the provider class', finishReason: 'stop' as const };
  }
}

describe('@Agent llm as a provider class token', () => {
  it('accepts a class in the metadata schema', () => {
    const parsed = frontMcpAgentMetadataSchema.parse({ name: 'by_class', llm: ClassTokenLlm });
    expect(parsed.llm).toBe(ClassTokenLlm);
  });

  it('still refuses a value that is no token, config or adapter', () => {
    expect(() => frontMcpAgentMetadataSchema.parse({ name: 'by_number', llm: 42 })).toThrow();
  });

  describe('resolving the class from the agent providers', () => {
    let server: TestFetchServer;

    beforeAll(async () => {
      @Agent({ name: 'by_class', inputSchema: {}, llm: ClassTokenLlm, providers: [ClassTokenLlm] })
      class ByClassAgent extends AgentContext {}

      @App({ id: 'class-token', name: 'Class token', agents: [ByClassAgent] })
      class ClassTokenApp {}

      server = await createTestFetchServer({
        info: { name: 'llm-class-token', version: '1.0.0' },
        apps: [ClassTokenApp],
      });
    });

    it('runs the agent with the provider instance as its model', async () => {
      const { message } = await rpc20260728(server.handler, 'tools/call', { name: 'invoke_by_class', arguments: {} });
      const result = message.result ?? {};
      const content = (result['content'] as Array<{ text?: string }> | undefined) ?? [];

      expect(result['isError']).not.toBe(true);
      expect(content.map((block) => block.text ?? '').join('\n')).toContain('answered by the provider class');
    });
  });
});
