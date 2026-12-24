/**
 * The request a callback of a `connect()` client runs in on a browser build without native `AsyncContext`
 * (`#async-context` → the browser implementation), when page code gives it while another request runs: that of the
 * client's own call, whose message calls it.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type DirectClient } from '../client.types';
import { type DirectMcpServer } from '../direct.types';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

/** Each callback that ran, with the session of the request it ran in. */
const ran: Array<{ callback: string; session?: string }> = [];
const note = (callback: string) =>
  void ran.push({ callback, session: new FrontMcpContextStorage().getStore()?.sessionId });

let begun: () => void;
let finish: () => void;

/** Runs until the test calls `finish`. */
@Tool({ name: 'wait', inputSchema: {} })
class WaitTool extends ToolContext {
  async execute() {
    await new Promise<void>((resolve) => {
      finish = resolve;
      begun();
    });
    return { session: this.context.sessionId };
  }
}

/** Sends its client a progress update and a message. */
@Tool({ name: 'report', inputSchema: {} })
class ReportTool extends ToolContext {
  async execute() {
    await this.progress(1, 2);
    await this.notify('halfway');
    return { session: this.context.sessionId };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WaitTool, ReportTool] })
class DeskApp {}

describe('a callback page code gives a connect() client while another request runs', () => {
  let server: DirectMcpServer;
  let client: DirectClient;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'callbacks', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    client = await server.connect({ session: { id: 'page', user: { sub: 'page' } } });
    await client.setLogLevel('info');
  });

  afterAll(async () => {
    await client.close();
    await server.dispose();
  });

  it("runs in the request of the client's own call", async () => {
    const waiting = new Promise<void>((resolve) => (begun = resolve));
    const other = server.callTool('wait', {}, { authContext: { sessionId: 'other', user: { sub: 'other' } } });
    await waiting;

    client.onNotification(({ method }) => note(method));
    const report = client.callTool('report', {}, { onProgress: () => note('onProgress') });
    finish();

    expect((await other).structuredContent).toEqual({ session: 'other' });
    expect(await report).toMatchObject({ structuredContent: { session: 'page' } });
    expect(ran).toEqual([
      { callback: 'onProgress', session: 'page' },
      { callback: 'notifications/message', session: 'page' },
    ]);
  });
});
