import { type } from 'arktype';

import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'users-tags',
  description: 'List the tags users carry, declared with an ArkType output schema',
  inputSchema: {},
  outputSchema: type('string[]'),
})
export default class UsersTagsTool extends ToolContext {
  async execute() {
    return ['customer', 'partner'];
  }
}
