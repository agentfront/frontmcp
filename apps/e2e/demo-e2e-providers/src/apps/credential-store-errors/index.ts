import { z } from '@frontmcp/lazy-zod';
import { App, Tool, ToolContext } from '@frontmcp/sdk';
import { MemoryStorageAdapter, type SetMemberOptions, type SetOptions } from '@frontmcp/utils';

export const STORE_SECRET = 'store-e2e-password-placeholder';

type StoreOperation = 'read' | 'write';

/** The vault's store: memory whose reads or writes throw, as `break-store` says, with a connection string in the error. */
export class BreakableStore extends MemoryStorageAdapter {
  static readonly failing = new Set<StoreOperation>();

  private check(operation: StoreOperation): void {
    if (!BreakableStore.failing.has(operation)) return;
    throw Object.assign(new Error(`redis://default:${STORE_SECRET}@cache.internal refused`), { code: 'ECONNREFUSED' });
  }

  override async get(key: string): Promise<string | null> {
    this.check('read');
    return super.get(key);
  }

  protected override async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    this.check('write');
    return super.doSet(key, value, options);
  }

  override async addToSet(key: string, members: string[], options?: SetMemberOptions): Promise<void> {
    this.check('write');
    return super.addToSet(key, members, options);
  }
}

export const factoryRuns = { count: 0 };

@Tool({
  name: 'break-store',
  description: "Makes the vault's store fail on reads, on writes, or on nothing",
  inputSchema: { fail: z.enum(['read', 'write', 'none']) },
})
class BreakStoreTool extends ToolContext {
  async execute({ fail }: { fail: 'read' | 'write' | 'none' }) {
    BreakableStore.failing.clear();
    if (fail !== 'none') BreakableStore.failing.add(fail);
    return { failing: fail };
  }
}

@Tool({ name: 'read-credential', description: 'Reads the crm credential', inputSchema: {} })
class ReadCredentialTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('crm');
    return { found: resolved !== null, factoryRuns: factoryRuns.count };
  }
}

@Tool({ name: 'factory-runs', description: 'How many times the crm factory ran', inputSchema: {} })
class FactoryRunsTool extends ToolContext {
  async execute() {
    return { factoryRuns: factoryRuns.count };
  }
}

@App({
  name: 'credential-store-errors',
  description: 'A credential store that fails on reads or writes (#1676)',
  tools: [BreakStoreTool, ReadCredentialTool, FactoryRunsTool],
})
export class CredentialStoreErrorsApp {}
