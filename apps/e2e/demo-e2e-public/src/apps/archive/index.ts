import {
  App,
  GetPromptResult,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  Tool,
  ToolContext,
} from '@frontmcp/sdk';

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

/** A resource with the same name as the notes app's `All Notes`, at another URI. */
@Resource({ uri: 'archive://all', name: 'All Notes', mimeType: 'application/json' })
class ArchivedNotesResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(['archived note']) }] };
  }
}

@App({
  id: 'archive',
  name: 'Archive',
  description: 'Archived notes, with tool, prompt and resource names the notes app also has',
  tools: [ListArchivedNotesTool],
  prompts: [SummarizeArchivedNotesPrompt],
  resources: [ArchivedNotesResource],
})
export class ArchiveApp {}
