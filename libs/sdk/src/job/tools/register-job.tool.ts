import { Tool, ToolContext } from '../../common';
import { ScriptJobNotSupportedError } from '../../errors';

@Tool({
  name: 'register_job',
  description: 'Refuses a job given as a script, and says what to use instead.',
  inputSchema: {},
  input: { undeclaredKeys: 'strip' },
  visibility: 'hidden',
})
export default class RegisterJobTool extends ToolContext {
  async execute() {
    return this.fail(new ScriptJobNotSupportedError());
  }
}
