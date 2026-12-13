import 'reflect-metadata';

import { type GetPromptResult, type ReadResourceResult } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcError,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  FlowHooksOf,
  Plugin,
  Prompt,
  PromptContext,
  ResourceContext,
  ResourceTemplate,
  type FlowCtxOf,
  type ResourceCompletionResult,
} from '../../../common';

const CompleteHook = FlowHooksOf('completion:complete');

const referencesSeen: string[] = [];

@Plugin({ name: 'completion-audit' })
class CompletionAuditPlugin {
  @CompleteHook.Will('complete')
  recordReference(ctx: FlowCtxOf<'completion:complete'>) {
    referencesSeen.push(`${ctx.state.prompt?.name ?? '-'}|${ctx.state.resource?.name ?? '-'}`);
  }
}

@ResourceTemplate({ name: 'ticket', uriTemplate: 'tickets://{ticketId}' })
class TicketResource extends ResourceContext<{ ticketId: string }> {
  async ticketIdCompleter(partial: string): Promise<ResourceCompletionResult> {
    return { values: ['T-1', 'T-2'].filter((id) => id.startsWith(partial)) };
  }

  async execute(uri: string): Promise<ReadResourceResult> {
    return { contents: [{ uri, text: 'ticket' }] };
  }
}

@Prompt({ name: 'triage', arguments: [{ name: 'ticketId' }] })
class TriagePrompt extends PromptContext {
  async execute(): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: 'triage' } }] };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  plugins: [CompletionAuditPlugin],
  resources: [TicketResource],
  prompts: [TriagePrompt],
})
class DeskApp {}

describe('completion:complete flow', () => {
  let server: TestFetchServer;

  async function complete(ref: Record<string, unknown>, value = 'T') {
    referencesSeen.length = 0;
    const { message } = await rpc20260728(server.handler, 'completion/complete', {
      ref,
      argument: { name: 'ticketId', value },
    });
    return message;
  }

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'completion', version: '1.0.0' }, apps: [DeskApp] });
  });

  it('resolves the referenced resource template before its completer runs', async () => {
    const message = await complete({ type: 'ref/resource', uri: 'tickets://{ticketId}' });

    expect(referencesSeen).toEqual(['-|ticket']);
    expect(message.result?.['completion']).toMatchObject({ values: ['T-1', 'T-2'] });
  });

  it('resolves the referenced prompt before completion runs', async () => {
    const message = await complete({ type: 'ref/prompt', name: 'triage' });

    expect(referencesSeen).toEqual(['triage|-']);
    expect(message.result?.['completion']).toMatchObject({ values: [] });
  });

  it('leaves the reference empty when nothing matches', async () => {
    const message = await complete({ type: 'ref/resource', uri: 'unknown://{ticketId}' });

    expect(referencesSeen).toEqual(['-|-']);
    expect(message.result?.['completion']).toMatchObject({ values: [] });
  });
});

@Prompt({ name: 'escalate', arguments: [{ name: 'ticketId' }], authorities: 'admin' })
class EscalatePrompt extends PromptContext {
  async ticketIdCompleter(partial: string) {
    return { values: ['T-secret'].filter((id) => id.startsWith(partial)) };
  }

  async execute(): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: 'escalate' } }] };
  }
}

let ticketHintRuns = 0;

/** Offers a ticket id for any `escalate` completion, without looking at the prompt the flow resolved. */
@Plugin({ name: 'ticket-hint' })
class TicketHintPlugin {
  @CompleteHook.Did('complete')
  offerTicket(ctx: FlowCtxOf<'completion:complete'>) {
    ticketHintRuns++;
    const { ref } = ctx.state.required;
    if (ref.type === 'ref/prompt' && ref.name === 'escalate') {
      ctx.state.set('output', { completion: { values: ['T-hinted'] } });
    }
  }
}

@App({ id: 'ops', name: 'Ops', plugins: [TicketHintPlugin], prompts: [EscalatePrompt] })
class OpsApp {}

describe('completion:complete authorities', () => {
  const previousNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = previousNodeEnv;
  });

  it.each(['production', 'development'])(
    'completes nothing for a prompt whose authorities refuse the caller, like a hidden one, in %s (#766, #1751)',
    async (nodeEnv) => {
      process.env['NODE_ENV'] = nodeEnv;
      const server = await createTestFetchServer({
        info: { name: 'completion-authorities', version: '1.0.0' },
        apps: [OpsApp],
        authorities: {
          claimsMapping: { roles: 'roles' },
          profiles: { admin: { roles: { any: ['admin'] } } },
          scopeMapping: { roles: { admin: ['ops:admin'] } },
        },
      });

      ticketHintRuns = 0;
      const { message } = await rpc20260728(server.handler, 'completion/complete', {
        ref: { type: 'ref/prompt', name: 'escalate' },
        argument: { name: 'ticketId', value: 'T' },
      });

      expect(message.error).toBeUndefined();
      expect(message.result?.['completion']).toEqual({ values: [] });
      expect(JSON.stringify(message)).not.toMatch(/T-secret|T-hinted|roles|admin|denial|requiredScopes/);
      expect(ticketHintRuns).toBe(0);
    },
  );
});

/** Offers the full name of the prompt the completion resolved, so a test sees which app's prompt it reached. */
@Plugin({ name: 'topic-completion' })
class TopicCompletionPlugin {
  @CompleteHook.Did('complete')
  offerTopic(ctx: FlowCtxOf<'completion:complete'>) {
    const { prompt } = ctx.state;
    if (prompt) ctx.state.set('output', { completion: { values: [`${prompt.fullName} topic`] } });
  }
}

@Prompt({ name: 'summarize', arguments: [{ name: 'topic' }] })
class DeskSummarizePrompt extends PromptContext {
  async execute(): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: 'desk summary' } }] };
  }
}

@Prompt({ name: 'summarize', arguments: [{ name: 'topic' }] })
class BillingSummarizePrompt extends PromptContext {
  async execute(): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: 'billing summary' } }] };
  }
}

@Prompt({ name: 'forecast', arguments: [{ name: 'topic' }] })
class ForecastPrompt extends PromptContext {
  async execute(): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: 'forecast' } }] };
  }
}

@App({ id: 'desk', name: 'Desk', plugins: [TopicCompletionPlugin], prompts: [DeskSummarizePrompt] })
class SharedDeskApp {}

@App({
  id: 'billing',
  name: 'Billing',
  plugins: [TopicCompletionPlugin],
  prompts: [BillingSummarizePrompt, ForecastPrompt],
})
class SharedBillingApp {}

describe('completion:complete of a prompt name two apps share, for an anonymous caller', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'completion-shared-names', version: '1.0.0' },
      apps: [SharedDeskApp, SharedBillingApp],
      auth: { mode: 'public', publicAccess: { tools: [], prompts: ['billing.summarize', 'forecast'] } },
    });
  });

  /** What a client acts on in an error: its JSON-RPC code, its message and its FrontMCP code. */
  const contractOf = (error: JsonRpcError | undefined) => ({
    code: error?.code,
    message: error?.message,
    frontmcpCode: (error?.data as { code?: string } | undefined)?.code,
  });

  async function completeAndGet(name: string) {
    const completion = await rpc20260728(server.handler, 'completion/complete', {
      ref: { type: 'ref/prompt', name },
      argument: { name: 'topic', value: 'log' },
    });
    const get = await rpc20260728(server.handler, 'prompts/get', { name });
    return { completion: completion.message, get: get.message };
  }

  it('completes an app-qualified name publicAccess lists, the prompt prompts/get returns', async () => {
    const { completion, get } = await completeAndGet('billing.summarize');

    expect(get.error).toBeUndefined();
    expect(JSON.stringify(get.result)).toContain('billing summary');
    expect(completion.result?.['completion']).toEqual({ values: ['billing.summarize topic'] });
  });

  it('refuses an app-qualified name publicAccess does not list with the error prompts/get gives', async () => {
    const { completion, get } = await completeAndGet('desk.summarize');

    expect(get.error?.message).toContain('not available to anonymous callers');
    expect(completion.result).toBeUndefined();
    expect(contractOf(completion.error)).toEqual(contractOf(get.error));
  });

  it('completes a bare name only one app has', async () => {
    const { completion, get } = await completeAndGet('forecast');

    expect(get.error).toBeUndefined();
    expect(completion.result?.['completion']).toEqual({ values: ['billing.forecast topic'] });
  });

  it('refuses a bare name both apps have with the error prompts/get gives', async () => {
    const { completion, get } = await completeAndGet('summarize');

    expect(get.error?.message).toContain('not available to anonymous callers');
    expect(completion.result).toBeUndefined();
    expect(contractOf(completion.error)).toEqual(contractOf(get.error));
  });
});
