import { Tool, ToolContext } from '@frontmcp/sdk';

import { notesStore } from '../data/notes.store';

@Tool({
  name: 'purge-notes',
  description: 'Delete every note (internal: never listed or callable by a client)',
  inputSchema: {},
  visibility: 'internal',
})
export default class PurgeNotesTool extends ToolContext {
  async execute(): Promise<string> {
    notesStore.clear();
    return 'purged';
  }
}
