import type { PromptEntry, ScopeEntry } from '../common';

/** The prompt a name refers to, by its bare or app-qualified name (`desk.summarize`), for prompts/get and completion. */
export function lookupPrompt(prompts: ScopeEntry['prompts'], name: string): PromptEntry | undefined {
  return prompts.findByName(name) ?? prompts.getPrompts(true).find((entry) => entry.fullName === name);
}
