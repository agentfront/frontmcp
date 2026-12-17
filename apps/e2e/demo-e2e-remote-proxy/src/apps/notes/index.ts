/**
 * Notes App — per-user state of a signed-in user in remote mode.
 */
import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import { KeepNoteTool } from './tools/keep-note.tool';
import { ReadNoteTool } from './tools/read-note.tool';

@App({
  id: 'notes',
  name: 'Notes',
  description: 'Keeps a note per signed-in user',
  plugins: [RememberPlugin.init({ type: 'memory', encryption: { enabled: false } })],
  tools: [KeepNoteTool, ReadNoteTool],
})
export class NotesApp {}
