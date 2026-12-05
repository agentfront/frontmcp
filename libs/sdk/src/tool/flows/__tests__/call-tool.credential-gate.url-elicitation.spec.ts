import 'reflect-metadata';

import { CREDENTIALS_ACCESSOR } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Resource, ResourceContext, Tool, ToolContext } from '../../../common';
import { ToolCredentialsRequiredError } from '../../../errors';

const CONNECT_URL = 'https://server.example/oauth/connect?token=signed';
const connectedProviders = new Set<string>();

const credentialsAccessor = {
  requireConnect: async ({ key }: { key: string }) =>
    connectedProviders.has(key) ? { connected: true, key } : { connected: false, key, resumeUrl: CONNECT_URL },
};

@Tool({ name: 'deploy', inputSchema: {}, authProviders: ['github'] })
class DeployTool extends ToolContext {
  async execute() {
    return { deployed: true };
  }
}

@Tool({ name: 'deploy_confirmed', inputSchema: {}, authProviders: ['github'] })
class DeployConfirmedTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Deploy now?', z.object({ confirmed: z.boolean() }));
    return { confirmed: answer.content?.confirmed === true };
  }
}

@Tool({ name: 'deploy_failed', inputSchema: {} })
class DeployFailedTool extends ToolContext {
  async execute(): Promise<{ deployed: boolean }> {
    this.fail(
      new ToolCredentialsRequiredError({ toolId: 'cloud:deploy_failed', providers: ['github'], authUrl: CONNECT_URL }),
    );
  }
}

@Resource({ name: 'deployments', uri: 'cloud://deployments' })
class DeploymentsResource extends ResourceContext {
  async execute(): Promise<never> {
    throw new ToolCredentialsRequiredError({
      toolId: 'cloud://deployments',
      providers: ['github'],
      authUrl: CONNECT_URL,
    });
  }
}

@App({
  id: 'cloud',
  name: 'Cloud',
  tools: [DeployTool, DeployConfirmedTool, DeployFailedTool],
  resources: [DeploymentsResource],
  providers: [{ provide: CREDENTIALS_ACCESSOR, useValue: credentialsAccessor }],
})
class CloudApp {}

const config = {
  info: { name: 'credential-gate-url-elicitation', version: '1.0.0' },
  apps: [CloudApp],
  logging: { level: LogLevel.Off },
  elicitation: { enabled: true },
};

const URL_ELICITATION = { capabilities: { elicitation: { form: {}, url: {} } } };

describe('the credential gate under MCP 2026-07-28', () => {
  beforeEach(() => connectedProviders.clear());

  it('asks a client that declared URL-mode elicitation to open the connect page', async () => {
    const server = await createTestFetchServer(config);
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'deploy', arguments: {} },
      URL_ELICITATION,
    );

    const inputRequests = message.result?.['inputRequests'] as Record<string, { params: Record<string, unknown> }>;
    expect(Object.keys(inputRequests)).toEqual(['connect-github']);
    expect(inputRequests['connect-github'].params).toEqual(
      expect.objectContaining({
        mode: 'url',
        url: CONNECT_URL,
        message: 'Connect github to continue: tool "cloud.deploy" needs it.',
        elicitationId: expect.any(String),
      }),
    );
  });

  it('runs the tool on the retry once the credential is connected', async () => {
    const server = await createTestFetchServer(config);
    connectedProviders.add('github');
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'deploy', arguments: {}, inputResponses: { 'connect-github': { action: 'accept' } } },
      URL_ELICITATION,
    );

    expect(message.result?.['structuredContent']).toEqual({ deployed: true });
  });

  it('answers an isError result for the model on the retry when the user declined', async () => {
    const server = await createTestFetchServer(config);
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'deploy', arguments: {}, inputResponses: { 'connect-github': { action: 'decline' } } },
      URL_ELICITATION,
    );

    expect(message.error).toBeUndefined();
    expect(message.result).toEqual(
      expect.objectContaining({
        isError: true,
        content: [{ type: 'text', text: `Connect github to use cloud.deploy: ${CONNECT_URL}` }],
        _meta: expect.objectContaining({
          code: 'TOOL_CREDENTIALS_REQUIRED',
          providers: ['github'],
          authUrl: CONNECT_URL,
        }),
      }),
    );
  });

  it('answers an isError result without asking a client that declared only form elicitation', async () => {
    const server = await createTestFetchServer(config);
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'deploy', arguments: {} },
      { capabilities: { elicitation: { form: {} } } },
    );

    expect(message.result?.['inputRequests']).toBeUndefined();
    expect(message.error).toBeUndefined();
    expect(message.result).toEqual(expect.objectContaining({ isError: true }));
  });

  it('asks the same of a tool that passes the error to this.fail()', async () => {
    const server = await createTestFetchServer(config);
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'deploy_failed', arguments: {} },
      URL_ELICITATION,
    );

    const inputRequests = message.result?.['inputRequests'] as Record<string, { params: Record<string, unknown> }>;
    expect(Object.keys(inputRequests)).toEqual(['connect-github']);
    expect(inputRequests['connect-github'].params).toEqual(expect.objectContaining({ mode: 'url', url: CONNECT_URL }));
  });

  it('answers a resource that raises it with input_required too', async () => {
    const server = await createTestFetchServer(config);
    const { message } = await rpc20260728(
      server.handler,
      'resources/read',
      { uri: 'cloud://deployments' },
      URL_ELICITATION,
    );

    const inputRequests = message.result?.['inputRequests'] as Record<string, { params: Record<string, unknown> }>;
    expect(Object.keys(inputRequests)).toEqual(['connect-github']);
  });

  it('answers a resource that raises it with -32003 for a client without URL-mode elicitation', async () => {
    const server = await createTestFetchServer(config);
    const { message } = await rpc20260728(
      server.handler,
      'resources/read',
      { uri: 'cloud://deployments' },
      {
        capabilities: {},
      },
    );

    expect(message.error).toEqual(
      expect.objectContaining({
        code: -32003,
        data: expect.objectContaining({ code: 'TOOL_CREDENTIALS_REQUIRED', authUrl: CONNECT_URL }),
      }),
    );
  });

  it("keeps the tool's own question apart from the connect page's answer", async () => {
    const server = await createTestFetchServer(config);
    connectedProviders.add('github');
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'deploy_confirmed', arguments: {}, inputResponses: { 'connect-github': { action: 'accept' } } },
      URL_ELICITATION,
    );

    const inputRequests = message.result?.['inputRequests'] as Record<string, { params: Record<string, unknown> }>;
    expect(Object.keys(inputRequests)).toEqual(['elicitation-1']);
    expect(inputRequests['elicitation-1'].params).toEqual(expect.objectContaining({ message: 'Deploy now?' }));
  });
});
