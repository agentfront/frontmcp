import type { PromptEntry, ScopeEntry } from '../common';

/**
 * The prompt a name refers to: by its name, or by its app-qualified name (`desk:summarize`), which prompts/list hands out
 * when names collide. prompts/get and completion/complete use it, so both reach the same prompt.
 */
export function lookupPrompt(prompts: ScopeEntry['prompts'], name: string): PromptEntry | undefined {
  return prompts.findByName(name) ?? prompts.getPrompts(true).find((entry) => entry.fullName === name);
}
