import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'set_language',
  description: 'Set the language the user wants answers in',
  inputSchema: { language: z.string().min(2).max(35) },
  outputSchema: { language: z.string() },
})
export class SetLanguage extends ToolContext {
  async execute({ language }: { language: string }) {
    // Kept for the session of this request. `scope: 'user'` keeps it for a signed-in caller across sessions.
    await this.remember.set('language', language, { ttl: 24 * 60 * 60 });
    return { language };
  }
}

@Tool({
  name: 'get_language',
  description: 'The language the user wants answers in',
  inputSchema: {},
  outputSchema: { language: z.string() },
})
export class GetLanguage extends ToolContext {
  async execute() {
    return { language: (await this.remember.get<string>('language')) ?? 'en' };
  }
}

/** Values are encrypted with `REMEMBER_SECRET`. Set it when the store outlives the process, or is shared. */
@App({
  id: 'preferences',
  name: 'Preferences',
  plugins: [RememberPlugin.init({ type: 'memory', quota: { maxEntries: 100, maxBytes: 100_000 } })],
  tools: [SetLanguage, GetLanguage],
})
export class PreferencesApp {}
