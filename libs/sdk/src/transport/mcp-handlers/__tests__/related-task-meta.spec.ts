/**
 * A request that names a related task (`_meta['io.modelcontextprotocol/related-task']`) is answered as the same
 * request without it: the name is metadata, and only the task runner's own run of a task-augmented call is treated
 * as that run.
 */
import 'reflect-metadata';

import { Client } from '@frontmcp/protocol/client';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { Scope } from '../../../scope/scope.instance';
import { isTaskRunContext, markTaskRunContext } from '../../../task/helpers/task-run-context';
import { createInMemoryServer } from '../../in-memory-server';
import { requestHandlerContext } from '../index';

const ran: string[] = [];

@Tool({ name: 'search', inputSchema: {} })
class SearchTool extends ToolContext {
  async execute() {
    ran.push('search');
    return 'found';
  }
}

@Tool({ name: 'close_ticket', inputSchema: {} })
class CloseTicketTool extends ToolContext {
  async execute() {
    ran.push('close_ticket');
    return 'closed';
  }
}

@Tool({ name: 'long_report', inputSchema: {}, execution: { taskSupport: 'required' } })
class LongReportTool extends ToolContext {
  async execute() {
    ran.push('long_report');
    return 'report';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SearchTool, CloseTicketTool, LongReportTool] })
class DeskApp {}

const RELATED_TASK = { 'io.modelcontextprotocol/related-task': { taskId: 'task-1' } };

async function connectClient(auth?: FrontMcpConfigInput['auth']) {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'related-task', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    ...(auth ? { auth } : {}),
  });
  const scope = instance.getScopes()[0] as Scope;
  const server = await createInMemoryServer(scope);
  const client = new Client({ name: 'spec', version: '1' });
  await client.connect(server.clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      await scope.dispose();
    },
  };
}

describe('a request that names a related task', () => {
  beforeEach(() => {
    ran.length = 0;
  });

  it('is held to publicAccess like any other anonymous call', async () => {
    const { client, close } = await connectClient({ mode: 'public', publicAccess: { tools: ['search'] } });
    try {
      const listed = await client.callTool({ name: 'search', arguments: {}, _meta: RELATED_TASK });
      const unlisted = await client.callTool({ name: 'close_ticket', arguments: {}, _meta: RELATED_TASK });

      expect(listed.isError).toBeFalsy();
      expect(unlisted.isError).toBe(true);
      expect(ran).toEqual(['search']);
    } finally {
      await close();
    }
  });

  it('still needs a task for a tool that runs as a task only', async () => {
    const { client, close } = await connectClient();
    try {
      const answer = await client
        .callTool({ name: 'long_report', arguments: {}, _meta: RELATED_TASK })
        .catch((error: unknown) => ({ isError: true, error }));

      expect(answer.isError).toBe(true);
      expect(ran).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe('requestHandlerContext', () => {
  it('leaves out the related task id the protocol server read from the request', () => {
    const signal = new AbortController().signal;

    const context = requestHandlerContext({ signal, requestId: 1, taskId: 'task-1' });

    expect(context).toEqual({ signal, requestId: 1 });
  });

  it('passes a context without one through as it is', () => {
    const context = { requestId: 1 };

    expect(requestHandlerContext(context)).toBe(context);
  });
});

describe('the task run context', () => {
  it('is known by the object the task runner marked, not by a task id on it', () => {
    const marked = { taskId: 'task-1' };
    markTaskRunContext(marked);

    expect(isTaskRunContext(marked)).toBe(true);
    expect(isTaskRunContext({ taskId: 'task-1' })).toBe(false);
    expect(isTaskRunContext({ ...marked })).toBe(false);
    expect(isTaskRunContext(undefined)).toBe(false);
  });
});
