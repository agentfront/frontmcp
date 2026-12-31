/**
 * Stdio entrypoint with a provider that keeps a timer running, as a connection pool would, until `onShutdown()`
 * clears it and writes `SHUTDOWN_MARKER`. Only the shutdown phase lets the process end. `slow-echo` answers after
 * `ms` milliseconds, to leave a request in flight.
 */
import { z } from '@frontmcp/lazy-zod';
import {
  App,
  event,
  FrontMcpInstance,
  Provider,
  Tool,
  ToolContext,
  type OnReady,
  type OnShutdown,
} from '@frontmcp/sdk';
import { writeFile } from '@frontmcp/utils';

import { serverConfig } from './config.js';

@Provider({ name: 'KeepAlive' })
class KeepAlive implements OnReady, OnShutdown {
  private timer?: ReturnType<typeof setInterval>;

  onReady(): void {
    this.timer = setInterval(() => undefined, 60_000);
  }

  async onShutdown(): Promise<void> {
    clearInterval(this.timer);
    const markerPath = process.env['SHUTDOWN_MARKER'];
    if (markerPath) await writeFile(markerPath, 'shutdown');
  }
}

@Tool({ name: 'slow-echo', inputSchema: { text: z.string(), ms: z.number() } })
class SlowEchoTool extends ToolContext {
  async execute(input: { text: string; ms: number }) {
    await new Promise((resolve) => setTimeout(resolve, input.ms));
    return { echo: input.text };
  }
}

const noteEdited = event({ name: 'note.edited', payloadSchema: { noteId: z.string() } });

@App({ name: 'Orphan', providers: [KeepAlive], tools: [SlowEchoTool], events: [noteEdited] })
class OrphanApp {}

FrontMcpInstance.runStdio({ ...serverConfig, apps: [...serverConfig.apps, OrphanApp] }).catch((err) => {
  console.error('Failed to start stdio server:', err);
  process.exit(1);
});
