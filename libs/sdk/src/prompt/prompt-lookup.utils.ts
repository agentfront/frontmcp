import { grantedRegistration, type AppGrantScope } from '../auth/app-grant';
import type { PromptEntry, ScopeEntry } from '../common';

/** The prompt a name refers to, by its bare or app-qualified name (`desk.summarize`), for prompts/get and completion. */
export function lookupPrompt(prompts: ScopeEntry['prompts'], name: string): PromptEntry | undefined {
  return prompts.findByName(name) ?? prompts.getPrompts(true).find((entry) => entry.fullName === name);
}

/** The prompt {@link lookupPrompt} found; a bare name several apps use is that of an app the caller's token was granted. */
export function grantedPrompt(
  scope: AppGrantScope & Pick<ScopeEntry, 'prompts' | 'providers'>,
  found: PromptEntry,
  name: string,
  authInfo: unknown,
): PromptEntry {
  return found.name === name ? grantedRegistration(scope, scope.prompts, found, authInfo) : found;
}
