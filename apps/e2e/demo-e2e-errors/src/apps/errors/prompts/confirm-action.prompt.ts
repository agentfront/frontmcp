import { ElicitationDisabledError, Prompt, PromptContext } from '@frontmcp/sdk';

/** Needs the client's confirmation, which this server cannot ask for: elicitation is off. */
@Prompt({
  name: 'confirm-action',
  description: 'Needs a confirmation the server cannot ask for',
  arguments: [],
})
export default class ConfirmActionPrompt extends PromptContext {
  async execute(): Promise<never> {
    throw new ElicitationDisabledError();
  }
}
