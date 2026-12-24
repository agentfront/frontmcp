/**
 * The resources a `subscriptions/listen` request names, on Node's AsyncLocalStorage and on the browser async context.
 *
 * Whether the listener may read them is checked in its request: before the answer for each URI it names, and later for
 * each update, whoever caused the update.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestCallers, type TestCallers } from '../../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { openRpcStream } from '../../../__test-utils__/helpers/open-rpc-stream.helpers';
import { type OpenSseStream } from '../../../__test-utils__/helpers/open-sse-stream.helpers';
import { App, Resource, ResourceContext, Tool, ToolContext } from '../../../common';
import { FrontMcpContextStorage } from '../../../context';

const storage = new FrontMcpContextStorage();
/** Whose request the note's switch is asked in. */
const askedIn: Array<string | undefined> = [];
const noteSwitch = {
  get: () => {
    askedIn.push(storage.getStore()?.authInfo?.user?.sub);
    return true;
  },
  subscribe: () => () => undefined,
};

@Resource({ name: 'today-note', uri: 'notes://today', enabled: noteSwitch })
class TodayNoteResource extends ResourceContext {
  async execute() {
    return 'buy milk';
  }
}

@Resource({ name: 'tomorrow-note', uri: 'notes://tomorrow' })
class TomorrowNoteResource extends ResourceContext {
  async execute() {
    return 'buy bread';
  }
}

@Resource({ name: 'editors-note', uri: 'notes://today/editors', authorities: 'editor' })
class EditorsNoteResource extends ResourceContext {
  async execute() {
    return 'for editors';
  }
}

@Tool({ name: 'touch', inputSchema: { uri: z.string() } })
class TouchTool extends ToolContext {
  async execute(input: { uri: string }) {
    this.notifyResourceUpdated(input.uri);
    // The listener's check comes while this request goes on
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { touched: input.uri };
  }
}

@App({
  id: 'notes',
  name: 'Notes',
  tools: [TouchTool],
  resources: [TodayNoteResource, TomorrowNoteResource, EditorsNoteResource],
})
class NotesApp {}

const updatedUris = (messages: JsonRpcMessage[]) =>
  messages.filter(({ method }) => method === 'notifications/resources/updated').map(({ params }) => params?.['uri']);

export function describeListenedResources(runtime: string): void {
  describe(`the resources of a subscriptions/listen request (${runtime})`, () => {
    let callers: TestCallers;
    let server: TestFetchServer;
    const streams: Array<OpenSseStream<JsonRpcMessage>> = [];

    beforeAll(async () => {
      callers = await createTestCallers(['listener', 'editor'], { editor: ['editor'] });
      server = await createTestFetchServer({
        info: { name: 'listened-notes', version: '1.0.0' },
        apps: [NotesApp],
        auth: callers.auth,
        authorities: { claimsMapping: { roles: 'roles' }, profiles: { editor: { roles: { any: ['editor'] } } } },
      });
    });

    afterEach(async () => {
      for (const stream of streams.splice(0)) await stream.close();
    });

    afterAll(() => disposeServers([server]));

    async function listen(caller: string, uris: string[]) {
      const params = { notifications: { resourceSubscriptions: uris } };
      const stream = await openRpcStream(server, 'subscriptions/listen', params, callers.headersOf(caller));
      streams.push(stream);
      const [acknowledgement] = await stream.until((messages) => messages.length === 1);
      return { stream, acknowledged: acknowledgement.params?.['notifications'] };
    }

    async function touch(caller: string, uri: string): Promise<void> {
      const headers = callers.headersOf(caller);
      const call = { name: 'touch', arguments: { uri } };
      const { message } = await rpc20260728(server.handler, 'tools/call', call, { headers });
      expect(message.result?.['structuredContent']).toEqual({ touched: uri });
    }

    it('are acknowledged in the order asked, those its caller may read', async () => {
      const uris = ['notes://tomorrow', 'notes://today/editors', 'notes://today', 'notes://tomorrow'];

      const { acknowledged } = await listen('listener', uris);

      expect(acknowledged).toEqual({ resourceSubscriptions: ['notes://tomorrow', 'notes://today'] });
    });

    it('are checked for the listener at each update, whoever caused it', async () => {
      const listener = await listen('listener', ['notes://today']);
      const editor = await listen('editor', ['notes://today']);
      askedIn.length = 0;

      await touch('editor', 'notes://today/editors');
      await touch('editor', 'notes://today');
      await editor.stream.until((messages) => updatedUris(messages).length === 2);
      const messages = await listener.stream.until((received) => updatedUris(received).includes('notes://today'));

      expect(updatedUris(messages)).toEqual(['notes://today']);
      expect(new Set(askedIn)).toEqual(new Set(['editor', 'listener']));
    });
  });
}
