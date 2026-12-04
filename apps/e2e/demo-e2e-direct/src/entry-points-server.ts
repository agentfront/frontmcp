/**
 * Demo E2E Direct - a `@FrontMcp`-decorated server for the direct entry points.
 *
 * `serve: false` keeps the decorator from starting an HTTP server: the tests pass the class to
 * `createDirect()`, `createForGraph()`, `createFetchHandler()` and `connect()`. It serves no jobs or
 * workflows.
 */
import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcp, Tool, ToolContext } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';
import { notesStore } from './apps/notes/data/notes.store';
import { serverConfig } from './config';

@Tool({
  name: 'search-notes',
  description: 'Search notes by title, optionally up to a limit',
  inputSchema: {
    query: z.string().describe('Text the title contains'),
    limit: z.number().int().positive().optional().describe('The most notes to return'),
  },
})
class SearchNotesTool extends ToolContext {
  async execute(input: { query: string; limit?: number }) {
    const found = notesStore.getAll().filter((note) => note.title.includes(input.query));
    return { titles: found.slice(0, input.limit ?? found.length).map((note) => note.title) };
  }
}

@App({ name: 'Search', description: 'Note search', tools: [SearchNotesTool] })
class SearchApp {}

@FrontMcp({ ...serverConfig, apps: [NotesApp, SearchApp], serve: false })
export class EntryPointsServer {}
