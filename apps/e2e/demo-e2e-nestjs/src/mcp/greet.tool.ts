import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { GreetingService } from '../nest/greeting.service';

@Tool({
  name: 'greet',
  description: 'Greets someone through the GreetingService of the Nest application',
  inputSchema: { name: z.string() },
})
export default class GreetTool extends ToolContext {
  async execute({ name }: { name: string }) {
    return this.get(GreetingService).greet(name);
  }
}
