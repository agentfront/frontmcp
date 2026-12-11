import { App, GetPromptResult, Prompt, PromptContext, Tool, ToolContext } from '@frontmcp/sdk';

/** A tool with the same name as the notes app's `list-notes`. */
@Tool({ name: 'list-notes', description: 'List archived notes', inputSchema: {} })
class ListArchivedNotesTool extends ToolContext {
  async execute() {
    return { archived: ['archived note'] };
  }
}

/** A prompt with the same name as the notes app's `summarize-notes`. */
@Prompt({ name: 'summarize-notes', description: 'Summarize archived notes', arguments: [] })
class SummarizeArchivedNotesPrompt extends PromptContext {
  async execute(): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: 'Summarize the archived notes.' } }] };
  }
}

@App({
  id: 'archive',
  name: 'Archive',
  description: 'Archived notes, with tool and prompt names the notes app also has',
  tools: [ListArchivedNotesTool],
  prompts: [SummarizeArchivedNotesPrompt],
})
export class ArchiveApp {}
