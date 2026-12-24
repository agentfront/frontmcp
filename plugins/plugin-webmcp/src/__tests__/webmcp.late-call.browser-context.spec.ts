import 'reflect-metadata';

import { create, LogLevel, Tool, ToolContext, type DirectClient, type DirectMcpServer } from '@frontmcp/sdk';

import WebMcpPlugin from '../webmcp.plugin';
import { FakeModelContext, settle } from './helpers/fake-model-context';

/**
 * A page calls its server through a `connect()` client, `server.callTool()` and the WebMCP plugin. In a browser without
 * AsyncContext their requests take turns, and one of them can await what a request of another one left: an event bus whose
 * `emit()` awaits its listeners.
 */
jest.mock('#async-context', () => jest.requireActual('../../../../libs/utils/src/async-context/browser-async-context'));

const listeners: Array<() => Promise<void>> = [];
/** The answers the listeners' calls got. */
const answers: unknown[] = [];

@Tool({ name: 'count_cart', inputSchema: {} })
class CountCartTool extends ToolContext {
  async execute() {
    return { items: 2 };
  }
}

@Tool({ name: 'follow_cart', inputSchema: {} })
class FollowCartTool extends ToolContext {
  async execute() {
    listeners.push(async () => void answers.push((await this.callTool('count_cart', {})).structuredContent));
    return { following: true };
  }
}

@Tool({ name: 'save_cart', inputSchema: {} })
class SaveCartTool extends ToolContext {
  async execute() {
    for (const listener of listeners.splice(0)) await listener();
    return { saved: true };
  }
}

const user = { sub: 'ada' };
const ENTRY_POINTS = ['connect()', 'server.callTool()', 'WebMCP'] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];
const pairs = ENTRY_POINTS.flatMap((follower) => ENTRY_POINTS.map((saver) => [follower, saver] as const));

describe.each([
  ['nobody is signed in', undefined],
  ['all name one user', user],
])('a late callTool() that a request of the page awaits, when %s', (_who, signedIn) => {
  let server: DirectMcpServer;
  let client: DirectClient;
  let callBy: Record<EntryPoint, (name: string) => Promise<unknown>>;

  beforeAll(async () => {
    const modelContext = new FakeModelContext();
    const authContext = signedIn && { user: signedIn };
    server = await create({
      info: { name: 'webmcp-late-call', version: '1.0.0' },
      tools: [CountCartTool, FollowCartTool, SaveCartTool],
      plugins: [WebMcpPlugin.init({ modelContext, authContext })],
      logging: { level: LogLevel.Off },
    });
    client = await server.connect(authContext && { session: authContext });
    await settle();
    callBy = {
      'connect()': (name) => client.callTool(name, {}),
      'server.callTool()': (name) => server.callTool(name, {}, { authContext }),
      WebMCP: (name) => modelContext.execute(name),
    };
  });

  beforeEach(() => {
    answers.length = 0;
  });

  afterAll(async () => {
    await client.close();
    await server.dispose();
  });

  it.each(pairs)('is answered for a tool called by %s and awaited by one called by %s', async (follower, saver) => {
    await callBy[follower]('follow_cart');

    await callBy[saver]('save_cart');
    await callBy[saver]('count_cart');

    expect(answers).toEqual([{ items: 2 }]);
  });
});
