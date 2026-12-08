/**
 * Credential values a request resolved through `this.authProviders` stay out of the tool's result and error (#1673):
 * replaced with `[REDACTED]`, with one warning per request naming the provider, unless `redactToolResults: false`.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import {
  App,
  FlowHooksOf,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type LogRecord,
} from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { ToolError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const CRM_KEY = 'crm-placeholder-value-1';
const BILLING_TOKEN = 'billing-placeholder-value-2';

async function crmKeyOf(tool: ToolContext): Promise<string> {
  const resolved = await tool.authProviders.get('crm');
  return resolved?.credential.type === 'api_key' ? resolved.credential.key : '';
}

@Tool({ name: 'crm_key_text', inputSchema: {} })
class CrmKeyTextTool extends ToolContext {
  async execute() {
    return `The key is ${await crmKeyOf(this)}`;
  }
}

@Tool({
  name: 'crm_key_structured',
  inputSchema: {},
  outputSchema: z.object({ key: z.string(), header: z.string(), note: z.string() }),
})
class CrmKeyStructuredTool extends ToolContext {
  async execute() {
    const headers = await this.authProviders.headers('crm');
    return { key: await crmKeyOf(this), header: headers['X-Api-Key'], note: 'unchanged' };
  }
}

@Tool({ name: 'crm_key_error', inputSchema: {} })
class CrmKeyErrorTool extends ToolContext {
  async execute(): Promise<string> {
    throw new ToolError(`The CRM refused key ${await crmKeyOf(this)}`, { data: { key: await crmKeyOf(this) } });
  }
}

@Tool({ name: 'crm_key_fail', inputSchema: {} })
class CrmKeyFailTool extends ToolContext {
  async execute(): Promise<string> {
    this.fail(`The CRM refused key ${await crmKeyOf(this)}`);
  }
}

@Tool({ name: 'both_keys', inputSchema: {} })
class BothKeysTool extends ToolContext {
  async execute() {
    const billing = await this.authProviders.get('billing');
    return { crm: await crmKeyOf(this), billing: billing?.credential, whole: JSON.stringify(billing) };
  }
}

@Tool({ name: 'crm_key_once', inputSchema: {}, idempotent: true })
class CrmKeyOnceTool extends ToolContext {
  async execute() {
    return { key: await crmKeyOf(this) };
  }
}

/** The credential `crm_key_hooked` resolved, which a hook after its execute() puts in its output. */
let hookedKey = '';

@Tool({ name: 'crm_key_hooked', inputSchema: {}, idempotent: true })
class CrmKeyHookedTool extends ToolContext {
  async execute() {
    hookedKey = await crmKeyOf(this);
    return { key: 'none' };
  }
}

@Tool({ name: 'keyed_call', inputSchema: { key: z.string(), target: z.string().optional() } })
class KeyedCallTool extends ToolContext {
  async execute(input: { key: string; target?: string }) {
    const result = await this.callTool(input.target ?? 'crm_key_once', {}, { idempotencyKey: input.key });
    return { inner: result.structuredContent, meta: result._meta ?? null };
  }
}

@Tool({ name: 'no_credential', inputSchema: {} })
class NoCredentialTool extends ToolContext {
  async execute() {
    return { text: `not a credential: ${CRM_KEY}` };
  }
}

const ToolHook = FlowHooksOf('tools:call-tool');
/** What a Did('execute') hook (such as the cache plugin, which stores it) read of each call's output. */
const keptAfterExecute: unknown[] = [];

@Plugin({ name: 'output-keeper' })
class OutputKeeperPlugin {
  @ToolHook.Did('execute')
  keep(ctx: FlowCtxOf<'tools:call-tool'>) {
    keptAfterExecute.push(ctx.state.toolContext?.output);
    const output = ctx.state.toolContext?.output as { key?: string } | undefined;
    if (ctx.state.tool?.metadata.name === 'crm_key_hooked' && output) output.key = hookedKey;
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  plugins: [OutputKeeperPlugin],
  tools: [
    CrmKeyTextTool,
    CrmKeyStructuredTool,
    CrmKeyErrorTool,
    CrmKeyFailTool,
    BothKeysTool,
    CrmKeyOnceTool,
    CrmKeyHookedTool,
    KeyedCallTool,
    NoCredentialTool,
  ],
})
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'RedactionWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const providers: CredentialProviderConfig[] = [
  {
    name: 'crm',
    scope: 'global',
    loading: 'lazy',
    origins: ['https://crm.example.com'],
    factory: async () => ({ type: 'api_key', key: CRM_KEY, headerName: 'X-Api-Key' }),
  },
  {
    name: 'billing',
    scope: 'global',
    loading: 'lazy',
    origins: ['https://billing.example.com'],
    factory: async () => ({ type: 'bearer', token: BILLING_TOKEN }),
  },
];

async function serverWith(redactToolResults?: boolean): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'result-redaction', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    authProvidersVault: { providers, ...(redactToolResults !== undefined && { redactToolResults }) },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
}

const redactionWarnings = () => warnings.filter((line) => line.includes('replaced with [REDACTED]'));
const textOf = (result: { content: unknown }) => JSON.stringify(result.content);

describe('credential values in tool results', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await serverWith();
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    warnings.length = 0;
  });

  it('are replaced in content text, with one warning naming the provider and not the value', async () => {
    const result = await server.callTool('crm_key_text', {});

    expect(textOf(result)).toContain('The key is [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(CRM_KEY);
    expect(redactionWarnings()).toEqual([expect.stringContaining('Tool "crm_key_text" answered with')]);
    expect(redactionWarnings()[0]).toContain('provider "crm"');
    expect(warnings.join('\n')).not.toContain(CRM_KEY);
  });

  it('are replaced in structuredContent, headers() values included, and leave the rest alone', async () => {
    const result = await server.callTool('crm_key_structured', {});

    expect(result.structuredContent).toEqual({ key: '[REDACTED]', header: '[REDACTED]', note: 'unchanged' });
    expect(JSON.stringify(result)).not.toContain(CRM_KEY);
    expect(redactionWarnings()).toHaveLength(1);
  });

  it('stay replaced when a keyed call to an idempotent tool replays its stored result', async () => {
    const alice = { authContext: { user: { sub: 'alice' }, extra: { sub: 'alice' } } };
    const first = await server.callTool('keyed_call', { key: 'order-1' }, alice);
    const replayed = await server.callTool('keyed_call', { key: 'order-1' }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { key: '[REDACTED]' } });
    expect(replayed.structuredContent).toMatchObject({
      inner: { key: '[REDACTED]' },
      meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(JSON.stringify(replayed)).not.toContain(CRM_KEY);
  });

  it('stay out of the stored result of an idempotent tool when a hook after execute() adds one', async () => {
    const alice = { authContext: { user: { sub: 'alice' }, extra: { sub: 'alice' } } };
    const first = await server.callTool('keyed_call', { key: 'hooked-1', target: 'crm_key_hooked' }, alice);
    const replayed = await server.callTool('keyed_call', { key: 'hooked-1', target: 'crm_key_hooked' }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { key: '[REDACTED]' } });
    expect(replayed.structuredContent).toMatchObject({
      inner: { key: '[REDACTED]' },
      meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(JSON.stringify(replayed)).not.toContain(CRM_KEY);
  });

  it('are replaced before the hooks after execute() read the output, so a cache never keeps them', async () => {
    keptAfterExecute.length = 0;

    await server.callTool('crm_key_structured', {});
    await server.callTool('crm_key_text', {});

    expect(keptAfterExecute).toEqual([
      { key: '[REDACTED]', header: '[REDACTED]', note: 'unchanged' },
      'The key is [REDACTED]',
    ]);
    expect(redactionWarnings()).toHaveLength(2);
  });

  it.each(['crm_key_error', 'crm_key_fail'])('are replaced in the error %s answers with', async (tool) => {
    const result = await server.callTool(tool, {});

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('The CRM refused key [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(CRM_KEY);
    expect(redactionWarnings()).toEqual([expect.stringContaining(`Tool "${tool}" threw an error carrying`)]);
  });

  it('name every provider found in one warning, and a serialized get() result is already redacted', async () => {
    const result = await server.callTool('both_keys', {});

    const answer = JSON.stringify(result);
    expect(answer).not.toContain(CRM_KEY);
    expect(answer).not.toContain(BILLING_TOKEN);
    expect(result.structuredContent).toMatchObject({ crm: '[REDACTED]', billing: { token: '[REDACTED]' } });
    expect(JSON.parse((result.structuredContent as { whole: string }).whole)).toMatchObject({
      providerId: 'billing',
      credential: { type: 'bearer', token: '[REDACTED]' },
    });
    expect(redactionWarnings()).toHaveLength(1);
    expect(redactionWarnings()[0]).toMatch(/provider "crm", "billing"|provider "billing", "crm"/);
  });

  it('are not looked for in a request that resolved no credential', async () => {
    const result = await server.callTool('no_credential', {});

    expect(result.structuredContent).toEqual({ text: `not a credential: ${CRM_KEY}` });
    expect(redactionWarnings()).toEqual([]);
  });
});

describe('authProvidersVault.redactToolResults: false', () => {
  it('sends the result as the tool built it, without a warning', async () => {
    warnings.length = 0;
    const server = await serverWith(false);
    try {
      const result = await server.callTool('crm_key_structured', {});

      expect(result.structuredContent).toEqual({ key: CRM_KEY, header: CRM_KEY, note: 'unchanged' });
      expect(redactionWarnings()).toEqual([]);
    } finally {
      await server.dispose();
    }
  });
});
