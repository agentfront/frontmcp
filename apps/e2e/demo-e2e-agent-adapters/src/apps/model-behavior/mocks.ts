/**
 * Mock model clients for the model-behavior agents: each counts its requests, so a test can tell how many times
 * the adapter sent one. No real API is ever called.
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Requests each mock received, by mock name. */
export const modelCalls: Record<string, number> = {};

function count(name: string): void {
  modelCalls[name] = (modelCalls[name] ?? 0) + 1;
}

/** An error as the provider SDKs throw it: a message and an HTTP status. */
function apiError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** An OpenAI client whose key was revoked: every request fails with a 401. */
export function createUnauthorizedOpenAIMock() {
  return {
    chat: {
      completions: {
        create: async () => {
          count('unauthorized');
          throw apiError(401, '401 Incorrect API key provided: sk-revo****');
        },
      },
    },
    responses: { create: async () => Promise.reject(new Error('Not used')) },
  };
}

/** An OpenAI client whose reply stops at the token limit (`finish_reason: 'length'`). */
export function createTruncatingOpenAIMock() {
  return {
    chat: {
      completions: {
        create: async () => {
          count('truncated');
          return {
            id: 'chatcmpl-length',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'The three causes are: first, the', refusal: null },
                finish_reason: 'length',
                logprobs: null,
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          };
        },
      },
    },
    responses: { create: async () => Promise.reject(new Error('Not used')) },
  };
}

const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

/**
 * A model that thinks: its first reply has a `thinking` block (with its signature) and a `redacted_thinking` block
 * before a `get-data` call; its second answers whether the assistant turn it was sent back began with them.
 */
export function createThinkingAnthropicMock(name: string) {
  return {
    messages: {
      create: async (params: { messages: Array<{ role: string; content: unknown }> }) => {
        count(name);
        const assistant = params.messages.find((m) => m.role === 'assistant');
        if (!assistant) {
          return {
            id: 'msg-think-1',
            type: 'message',
            role: 'assistant',
            model: 'claude-mock',
            content: [
              { type: 'thinking', thinking: 'The user wants a lookup; call get-data.', signature: 'sig-e2e' },
              { type: 'redacted_thinking', data: 'opaque-e2e' },
              { type: 'tool_use', id: 'toolu_think_1', name: 'get-data', input: { key: 'thought' } },
            ],
            stop_reason: 'tool_use',
            stop_sequence: null,
            usage,
          };
        }
        const blocks = Array.isArray(assistant.content) ? (assistant.content as Array<Record<string, unknown>>) : [];
        const sentBack =
          blocks[0]?.['type'] === 'thinking' &&
          blocks[0]?.['signature'] === 'sig-e2e' &&
          blocks[1]?.['type'] === 'redacted_thinking' &&
          blocks[2]?.['type'] === 'tool_use';
        return {
          id: 'msg-think-2',
          type: 'message',
          role: 'assistant',
          model: 'claude-mock',
          content: [{ type: 'text', text: `thinking sent back: ${sentBack ? 'yes' : 'no'}` }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage,
        };
      },
    },
  };
}

/** A model that refuses `temperature` with a 400, as models that think do, and answers a request without it. */
export function createTemperatureRefusingAnthropicMock(name: string) {
  return {
    messages: {
      create: async (params: { temperature?: number }) => {
        count(name);
        if (params.temperature !== undefined) {
          throw apiError(400, '400 temperature is not supported for this model');
        }
        return {
          id: 'msg-temp-1',
          type: 'message',
          role: 'assistant',
          model: 'claude-mock',
          content: [{ type: 'text', text: 'answered without temperature' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage,
        };
      },
    },
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

let messagesApiUrl: Promise<string> | undefined;

/**
 * A local Messages API that behaves as API version 2026-10-21, which `@anthropic-ai/sdk` 1.x sends: a request with
 * `temperature`, `top_p` or `top_k` gets a 400. The reply names the API version and credential header it got.
 */
export function startMessagesApiMock(name: string): Promise<string> {
  messagesApiUrl ??= new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      count(name);
      const body = await readJsonBody(req);
      res.setHeader('content-type', 'application/json');
      const sampling = ['temperature', 'top_p', 'top_k'].find((key) => key in body);
      if (sampling) {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: `${sampling}: Extra inputs are not permitted` },
          }),
        );
        return;
      }
      const credential = req.headers['authorization'] ? 'authorization' : 'x-api-key';
      res.end(
        JSON.stringify({
          id: 'msg-api-1',
          type: 'message',
          role: 'assistant',
          model: body['model'],
          content: [
            { type: 'text', text: `answered on API ${req.headers['anthropic-version']} with the key in ${credential}` },
          ],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage,
        }),
      );
    });
    server.unref();
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
  return messagesApiUrl;
}
