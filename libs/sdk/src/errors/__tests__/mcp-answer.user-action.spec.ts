/**
 * D4 (#1704): errors the user must act on (ToolCredentialsRequiredError, AuthorizationRequiredError).
 *
 * A client that declared URL-mode elicitation is asked to open the page: `-32042` on 2025-11-25, an `input_required`
 * result on 2026-07-28. Any other client gets an `isError` result in `tools/call` that tells the model what to ask the
 * user, and `-32003` elsewhere. Never `-32001`. Thrown or passed to `this.fail()`, the same answer.
 */
import { FlowControl } from '../../common/interfaces/flow.interface';
import { MrtrExchange } from '../../transport/mcp-20260728/mrtr';
import { AuthorizationRequiredError } from '../authorization-required.error';
import {
  toMcpAnswer,
  URL_ELICITATION_REQUIRED,
  type AnswerClient,
  type InputRequiredLike,
  type McpAnswer,
} from '../mcp-answer';
import { ToolCredentialsRequiredError } from '../tool-credentials-required.error';

const CONNECT_URL = 'https://server.example/oauth/connect?token=signed';
const AUTH_URL = 'https://server.example/oauth/authorize?ticket=t';
// The text the model reads shows the page without its signed ticket
const AUTH_PAGE = 'https://server.example/oauth/authorize';

const errors = {
  credentials: () =>
    new ToolCredentialsRequiredError({ toolId: 'deploy_app', providers: ['github'], authUrl: CONNECT_URL }),
  authorization: () => new AuthorizationRequiredError({ appId: 'slack', toolId: 'send_message', authUrl: AUTH_URL }),
};
const expected = {
  credentials: {
    key: 'connect-github',
    url: CONNECT_URL,
    message: 'Connect github to continue: tool "deploy_app" needs it.',
    text: `Connect github to use deploy_app: ${CONNECT_URL}`,
    meta: { code: 'TOOL_CREDENTIALS_REQUIRED', tool: 'deploy_app', providers: ['github'], authUrl: CONNECT_URL },
  },
  authorization: {
    key: 'authorize-slack',
    url: AUTH_URL,
    message: 'Authorize slack to continue: tool "send_message" needs it.',
    text: `Authorize slack to use send_message: ${AUTH_PAGE}`,
    meta: { code: 'AUTHORIZATION_REQUIRED', tool: 'send_message', app: 'slack', authUrl: AUTH_URL },
  },
};

type Kind = keyof typeof errors;
const KINDS: Kind[] = ['credentials', 'authorization'];

function failed(error: Error): FlowControl {
  try {
    FlowControl.fail(error);
  } catch (signal) {
    return signal as FlowControl;
  }
  throw new Error('FlowControl.fail did not throw');
}

const raisings: Array<[string, (error: Error) => unknown]> = [
  ['thrown', (error) => error],
  ['passed to this.fail()', failed],
];

function exchangeOf(capabilities: Record<string, unknown>, inputResponses?: Record<string, Record<string, unknown>>) {
  return new MrtrExchange({
    clientCapabilities: capabilities,
    binding: { principal: 'user-1', binding: 'tools/call:deploy_app' },
    ...(inputResponses ? { inputResponses } : {}),
  });
}

const URL_MODE = { elicitation: { form: {}, url: {} } };

describe('toMcpAnswer: errors the user must act on', () => {
  describe.each(KINDS)('%s', (kind) => {
    describe.each(raisings)('%s', (_how, raise) => {
      it('asks a 2025-11-25 client that declared URL-mode elicitation with -32042', () => {
        const answer = toMcpAnswer(raise(errors[kind]()), {
          method: 'tools/call',
          protocolVersion: '2025-11-25',
          client: { urlElicitation: true },
        });

        expect(answer).toMatchObject({
          outcome: 'protocol',
          httpStatus: 200,
          jsonRpc: {
            code: URL_ELICITATION_REQUIRED,
            message: expected[kind].text,
            data: {
              ...expected[kind].meta,
              errorId: expect.any(String),
              elicitations: [
                {
                  mode: 'url',
                  elicitationId: expect.stringMatching(/^elicit-/),
                  url: expected[kind].url,
                  message: expected[kind].message,
                },
              ],
            },
          },
        });
      });

      it('asks a 2026-07-28 client that declared URL-mode elicitation with an input_required URL elicitation', () => {
        const answer = toMcpAnswer(raise(errors[kind]()), {
          method: 'tools/call',
          protocolVersion: '2026-07-28',
          client: { urlElicitation: true, inputExchange: exchangeOf(URL_MODE) },
        });

        expect(answer.outcome).toBe('signal');
        const signal = (answer as Extract<McpAnswer, { outcome: 'signal' }>).signal as InputRequiredLike;
        expect(signal.inputRequests).toEqual({
          [expected[kind].key]: {
            method: 'elicitation/create',
            params: expect.objectContaining({
              mode: 'url',
              url: expected[kind].url,
              message: expected[kind].message,
              elicitationId: expect.any(String),
            }),
          },
        });
        expect(typeof signal.requestState).toBe('string');
      });

      it('answers a client without URL-mode elicitation with an isError result for the model', () => {
        const answer = toMcpAnswer(raise(errors[kind]()), {
          method: 'tools/call',
          protocolVersion: '2025-11-25',
          client: { urlElicitation: false },
        });

        expect(answer).toMatchObject({
          outcome: 'result',
          result: {
            isError: true,
            content: [{ type: 'text', text: expected[kind].text }],
            _meta: { ...expected[kind].meta, errorId: expect.any(String), timestamp: expect.any(String) },
          },
        });
      });

      it('answers the same isError result on 2026-07-28 without URL-mode elicitation', () => {
        const answer = toMcpAnswer(raise(errors[kind]()), {
          method: 'tools/call',
          protocolVersion: '2026-07-28',
          client: { urlElicitation: false, inputExchange: exchangeOf({ elicitation: { form: {} } }) },
        });

        expect(answer).toMatchObject({ outcome: 'result', result: { isError: true } });
      });
    });

    it.each([['accept'], ['decline'], ['cancel']])(
      'answers the 2026-07-28 retry that carries the answer %s with the isError result, not a new ask',
      (action) => {
        const answer = toMcpAnswer(errors[kind](), {
          method: 'tools/call',
          protocolVersion: '2026-07-28',
          client: { urlElicitation: true, inputExchange: exchangeOf(URL_MODE, { [expected[kind].key]: { action } }) },
        });

        expect(answer).toMatchObject({ outcome: 'result', result: { isError: true } });
      },
    );

    it('never sends -32042 on 2026-07-28, even without an exchange', () => {
      const answer = toMcpAnswer(errors[kind](), {
        method: 'tools/call',
        protocolVersion: '2026-07-28',
        client: { urlElicitation: true },
      });

      expect(answer.outcome).toBe('result');
    });

    it('stores the isError result in a task (no client to ask)', () => {
      expect(toMcpAnswer(errors[kind](), { method: 'tools/call' })).toMatchObject({
        outcome: 'result',
        result: { isError: true, content: [{ type: 'text', text: expected[kind].text }] },
      });
    });

    describe.each([['resources/read'], ['prompts/get']])('outside tools/call (%s)', (method) => {
      it('answers -32003 with the same data, never -32001', () => {
        const answer = toMcpAnswer(failed(errors[kind]()), { method, client: { urlElicitation: false } });

        expect(answer).toMatchObject({
          outcome: 'protocol',
          jsonRpc: { code: -32003, message: expected[kind].text, data: expected[kind].meta },
        });
      });

      it('asks a client that declared URL-mode elicitation, as in tools/call', () => {
        const client: AnswerClient = { urlElicitation: true };
        expect(toMcpAnswer(errors[kind](), { method, protocolVersion: '2025-11-25', client })).toMatchObject({
          outcome: 'protocol',
          jsonRpc: { code: URL_ELICITATION_REQUIRED },
        });
        expect(
          toMcpAnswer(errors[kind](), {
            method,
            protocolVersion: '2026-07-28',
            client: { urlElicitation: true, inputExchange: exchangeOf(URL_MODE) },
          }).outcome,
        ).toBe('signal');
      });
    });

    describe.each([['tools/list'], ['resources/list'], ['completion/complete']])(
      'a 2026-07-28 method that cannot answer input_required (%s)',
      (method) => {
        it('answers the class error even to a client that declared URL-mode elicitation', () => {
          const answer = toMcpAnswer(failed(errors[kind]()), {
            method,
            protocolVersion: '2026-07-28',
            client: { urlElicitation: true, inputExchange: exchangeOf(URL_MODE) },
          });

          expect(answer).toMatchObject({
            outcome: 'protocol',
            jsonRpc: { code: -32003, message: expected[kind].text, data: expected[kind].meta },
          });
        });

        it('still asks with -32042 on a 2025-11-25 session', () => {
          const answer = toMcpAnswer(errors[kind](), {
            method,
            protocolVersion: '2025-11-25',
            client: { urlElicitation: true },
          });

          expect(answer).toMatchObject({ outcome: 'protocol', jsonRpc: { code: URL_ELICITATION_REQUIRED } });
        });
      },
    );
  });

  describe('a connect page that asks for a confirmation code (#1694)', () => {
    const CODED_URL = 'https://server.example/oauth/connect?token=asks-for-the-code';
    const coded = () =>
      new ToolCredentialsRequiredError({
        toolId: 'deploy_app',
        providers: ['github'],
        authUrls: { github: CONNECT_URL },
        confirmations: { github: { url: CODED_URL, code: 'K7QM-2XRA' } },
      });

    it('names the page that asks for the code in the -32042 answer that shows the code', () => {
      const answer = toMcpAnswer(coded(), {
        method: 'tools/call',
        protocolVersion: '2025-11-25',
        client: { urlElicitation: true },
      });

      expect(answer).toMatchObject({
        outcome: 'protocol',
        jsonRpc: {
          code: URL_ELICITATION_REQUIRED,
          message: `Connect github to use deploy_app: ${CODED_URL}`,
          data: { authUrl: CODED_URL, elicitations: [{ url: CODED_URL }] },
        },
      });
    });

    it.each([
      ['a 2026-07-28 retry that carries the answer', '2026-07-28', true],
      ['a task, with no client to ask', undefined, false],
    ])('gives %s the page that asks for no code', (_case, protocolVersion, answered) => {
      const answer = toMcpAnswer(coded(), {
        method: 'tools/call',
        ...(protocolVersion && { protocolVersion }),
        ...(answered && {
          client: {
            urlElicitation: true,
            inputExchange: exchangeOf(URL_MODE, { 'connect-github': { action: 'accept', content: {} } }),
          },
        }),
      });

      expect(answer).toMatchObject({
        outcome: 'result',
        result: { isError: true, content: [{ text: `Connect github to use deploy_app: ${CONNECT_URL}` }] },
      });
      expect(JSON.stringify(answer)).not.toMatch(/K7QM-2XRA|asks-for-the-code/);
    });
  });

  it('asks every provider at once', () => {
    const error = new ToolCredentialsRequiredError({
      toolId: 'deploy_app',
      providers: ['github', 'slack'],
      authUrls: { github: CONNECT_URL, slack: 'https://server.example/oauth/connect?token=s' },
    });

    const legacy = toMcpAnswer(error, { method: 'tools/call', client: { urlElicitation: true } });
    expect((legacy as Extract<McpAnswer, { outcome: 'protocol' }>).jsonRpc.data).toMatchObject({
      elicitations: [{ url: CONNECT_URL }, { url: 'https://server.example/oauth/connect?token=s' }],
    });

    const modern = toMcpAnswer(error, {
      method: 'tools/call',
      protocolVersion: '2026-07-28',
      client: { urlElicitation: true, inputExchange: exchangeOf(URL_MODE) },
    });
    expect(
      Object.keys(((modern as Extract<McpAnswer, { outcome: 'signal' }>).signal as InputRequiredLike).inputRequests),
    ).toEqual(['connect-github', 'connect-slack']);
  });

  it('answers a caller that has to sign in with the isError result, even to a URL-mode client', () => {
    const error = new ToolCredentialsRequiredError({
      toolId: 'deploy_app',
      providers: ['github'],
      signInRequired: true,
    });

    expect(toMcpAnswer(error, { method: 'tools/call', client: { urlElicitation: true } })).toMatchObject({
      outcome: 'result',
      result: {
        content: [{ type: 'text', text: 'Sign in to this server, then connect github to use deploy_app.' }],
        _meta: { signInRequired: true, providers: ['github'] },
      },
    });
  });
});
