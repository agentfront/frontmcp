import { z } from '@frontmcp/lazy-zod';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  op: z.enum(['add', 'update', 'approve', 'disable', 'remove', 'get', 'list']),
  id: z.string().optional(),
  entry: z.record(z.string(), z.unknown()).optional(),
  patch: z.record(z.string(), z.unknown()).optional(),
};

/** Calls the WAG registry as the caller, and answers a refusal as data: its error name, message and problems. */
@Tool({ name: 'wag-registry', description: 'Read and write the WAG registry', inputSchema })
class WagRegistryTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>) {
    const registry = this.wagRegistry;
    try {
      switch (input.op) {
        case 'add':
          return { result: await registry.add(input.entry as never) };
        case 'update':
          return { result: await registry.update(String(input.id), (input.patch ?? {}) as never) };
        case 'approve':
          return { result: await registry.approve(String(input.id)) };
        case 'disable':
          return { result: await registry.disable(String(input.id)) };
        case 'remove':
          await registry.remove(String(input.id));
          return { result: null };
        case 'get':
          return { result: (await registry.get(String(input.id))) ?? null };
        case 'list':
          return { result: await registry.list() };
      }
    } catch (error) {
      const refused = error as Error & { problems?: readonly string[] };
      return { error: refused.name, message: refused.message, problems: refused.problems ?? [] };
    }
  }
}

/** The caller's subject and tenant. */
@Tool({ name: 'whoami', description: 'Who the token speaks for', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub, tenant: this.auth.user.tenantId ?? null, kind: this.auth.principal.kind };
  }
}

@App({ id: 'wag-registry', name: 'WAG registry', tools: [WagRegistryTool, WhoAmITool] })
export class WagRegistryApp {}
