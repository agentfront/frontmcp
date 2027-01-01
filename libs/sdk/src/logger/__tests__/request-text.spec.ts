/** What the server's own log lines show of a request, an error and logged data: a short one whole, a long one's start. */
import 'reflect-metadata';

import { App, LogLevel, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { headersForLog } from '../../scope/flows/request-log.redaction';
import { type Scope } from '../../scope/scope.instance';
import { createWebFetchHandler } from '../../transport/web-fetch-handler';
import {
  dataForLog,
  errorMessageForLog,
  errorStackForLog,
  MAX_LOGGED_BLOCK,
  MAX_LOGGED_FIELD,
  MAX_LOGGED_MESSAGE,
  requestTextForLog,
} from '../request-text';

describe('requestTextForLog', () => {
  it('shows a short text, a number and nothing as they are', () => {
    expect(['tools/list', 7, true, null, undefined].map(requestTextForLog)).toEqual([
      'tools/list',
      7,
      true,
      null,
      undefined,
    ]);
  });

  it('shows the start of a long text and how much follows', () => {
    expect(requestTextForLog('a'.repeat(MAX_LOGGED_FIELD + 5))).toBe(
      `${'a'.repeat(MAX_LOGGED_FIELD)}… (5 more characters)`,
    );
  });

  it('shows an object and a list as their kind', () => {
    expect([requestTextForLog({ a: 1 }), requestTextForLog(['a'])]).toEqual(['(object)', '(list)']);
  });
});

describe('errors and data in the log', () => {
  it('shows a usual error whole', () => {
    const error = new Error('Tool "echo" not found');

    expect(errorMessageForLog(error)).toBe('Tool "echo" not found');
    expect(errorStackForLog(error)).toContain('request-text.spec');
    expect(errorMessageForLog('refused')).toBe('refused');
    expect(errorStackForLog('refused')).toBeUndefined();
  });

  it('cuts a long message, also in the stack, and keeps the frames', () => {
    const error = new Error('n'.repeat(100_000));

    expect(errorMessageForLog(error).length).toBeLessThan(MAX_LOGGED_MESSAGE + 50);
    expect(errorStackForLog(error)?.length).toBeLessThan(MAX_LOGGED_BLOCK + 50);
    expect(errorStackForLog(error)).toContain('request-text.spec');
  });

  it('shows small data as it is and the start of the JSON of large data', () => {
    const small = { step: 2 };
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(dataForLog(small)).toBe(small);
    expect(dataForLog({ rows: 'r'.repeat(10_000) })).toMatch(/^\{"rows":"r+… \(\d+ more characters\)$/);
    expect(dataForLog('d'.repeat(10_000))).toHaveLength(MAX_LOGGED_BLOCK + '… (6000 more characters)'.length);
    expect(dataForLog(circular)).toBe('(object)');
    expect(dataForLog(3)).toBe(3);
  });
});

describe('headersForLog', () => {
  it('shows the headers of a usual request whole', () => {
    const headers = { accept: 'application/json', 'x-forwarded-for': ['10.0.0.1', '10.0.0.2'], host: 'localhost' };

    expect(headersForLog(headers)).toEqual(headers);
  });

  it('shows the start of a long value, and says how many headers it leaves out', () => {
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`x-${index}`, 'v'.repeat(300)]));
    const shown = headersForLog(many);

    expect(shown['x-0']).toBe(`${'v'.repeat(MAX_LOGGED_FIELD)}… (100 more characters)`);
    expect(JSON.stringify(shown).length).toBeLessThan(6_000);
    expect(shown['...']).toBe(`${150 - (Object.keys(shown).length - 1)} more headers`);
  });
});

describe('the request log', () => {
  const records: LogRecord[] = [];

  @LogTransport({ name: 'Records', description: 'Keeps the records' })
  class RecordsTransport extends LogTransportInterface {
    log(record: LogRecord): void {
      records.push(record);
    }
  }

  @Tool({ name: 'ping', inputSchema: {} })
  class PingTool extends ToolContext {
    async execute() {
      this.logger.info('x'.repeat(5_000));
      return { pong: true };
    }
  }

  @App({ id: 'desk', name: 'Desk', tools: [PingTool] })
  class DeskApp {}

  let instance: FrontMcpInstance;
  let send: (body: object) => Promise<Response>;

  beforeAll(async () => {
    instance = await FrontMcpInstance.createForGraph({
      info: { name: 'request-log', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Info, enableConsole: false, transports: [RecordsTransport] },
    } as never);
    const handler = createWebFetchHandler(instance.getScopes()[0] as Scope);
    send = (body) =>
      handler(
        new Request('https://mcp.example.com/', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2025-06-18',
          },
          body: JSON.stringify(body),
        }),
      );
  });
  afterAll(async () => instance?.shutdown());
  beforeEach(() => (records.length = 0));

  const requestLine = () => records.find(({ message }) => message.includes('▶'))?.args[0];

  it('names the method of a request, and the start of a long one', async () => {
    await send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(requestLine()).toMatchObject({ method: 'POST', path: '/', bodyMethod: 'tools/list' });

    records.length = 0;
    await send({ jsonrpc: '2.0', id: 1, method: `x/${'y'.repeat(500)}`, params: {} });
    expect(requestLine()).toMatchObject({ bodyMethod: `x/${'y'.repeat(198)}… (302 more characters)` });
  });

  it("writes what the server's own code logs whole", async () => {
    await (await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping', arguments: {} } })).text();

    expect(records.some(({ message }) => message === 'x'.repeat(5_000))).toBe(true);
  });
});
