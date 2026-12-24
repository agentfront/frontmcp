/** The request a file event of a channel is handled in: a new one for each event, with a trace of its own. */
import 'reflect-metadata';

import { type FileWatchEvent } from '@frontmcp/utils';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import { App, Channel, ChannelContext, LogLevel, type ChannelNotification } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';

/** Hands a file event to the watch the framework started. */
let report: (event: FileWatchEvent) => void = () => undefined;

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  watchFiles: () => {
    const next = () => new Promise<FileWatchEvent>((resolve) => (report = resolve));
    let event = next();
    return (async function* () {
      for (;;) {
        const reported = await event;
        event = next();
        yield reported;
      }
    })();
  },
}));

/** The request each file event was handled in. */
const handledIn: Array<{ requestId: string; traceId: string }> = [];

@Channel({ name: 'inbox', source: { type: 'file-watcher', paths: ['./inbox'] } })
class InboxChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    const { requestId, traceContext } = this.context;
    handledIn.push({ requestId, traceId: traceContext.traceId });
    return { content: 'arrived' };
  }
}

@App({ id: 'files', name: 'Files', channels: [InboxChannel] })
class FilesApp {}

describe('the request a file event is handled in', () => {
  it('is another one for each event, with a trace of its own', async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'file-events', version: '1.0.0' },
      apps: [FilesApp],
      logging: { level: LogLevel.Off },
      channels: { enabled: true },
    });

    try {
      for (const [handled, type] of (['add', 'change'] as const).entries()) {
        report({ type, path: '/work/inbox/report.csv' });
        await waitFor(() => handledIn.length === handled + 1, { interval: 5 });
      }

      expect(new Set(handledIn.map(({ requestId }) => requestId)).size).toBe(2);
      expect(new Set(handledIn.map(({ traceId }) => traceId)).size).toBe(2);
    } finally {
      await (instance.getScopes()[0] as Scope).dispose();
    }
  });
});
