import 'reflect-metadata';

import * as v from 'valibot';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { Agent, AgentContext, App } from '../../index';

/** An agent whose output schema validates asynchronously answers with the awaited, transformed output. */

const llmAdapter = { completion: jest.fn().mockResolvedValue({ content: 'done', finishReason: 'stop' }) };

@Agent({
  name: 'weather',
  description: 'Reports a temperature its Valibot output schema rounds asynchronously',
  inputSchema: {},
  outputSchema: v.objectAsync({
    temp: v.pipeAsync(
      v.number(),
      v.transformAsync(async (temp) => Math.round(temp)),
    ),
  }),
  outputJsonSchema: { type: 'object', properties: { temp: { type: 'number' } }, required: ['temp'] },
  llm: { adapter: llmAdapter },
})
class WeatherAgent extends AgentContext {
  override async execute() {
    return { temp: 20.6 };
  }
}

@App({ id: 'desk', name: 'Desk', agents: [WeatherAgent] })
class DeskApp {}

describe('an agent output schema that validates asynchronously', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'agent-output-async', version: '1.0.0' }, apps: [DeskApp] });
  });

  it('answers with the awaited output', async () => {
    const { message } = await rpc20260728(server.handler, 'tools/call', { name: 'invoke_weather', arguments: {} });
    const result = message.result as { isError?: boolean; structuredContent?: unknown };

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ temp: 21 });
  });
});
