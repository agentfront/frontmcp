import { type EntryOwnerRef, type ScopeEntry } from '../common';
import { WorkflowEntry } from '../common/entries/workflow.entry';
import { type WorkflowMetadata } from '../common/metadata/workflow.metadata';
import { type WorkflowRecord } from '../common/records/workflow.record';
import type HookRegistry from '../hooks/hook.registry';
import type ProviderRegistry from '../provider/provider.registry';
import { warnOfSlowPatterns } from '../schema/slow-patterns';

/**
 * Concrete implementation of a workflow that can be executed.
 */
export class WorkflowInstance extends WorkflowEntry {
  private readonly _providers: ProviderRegistry;
  readonly scope: ScopeEntry;
  readonly hooks: HookRegistry;

  constructor(record: WorkflowRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record);
    this.owner = owner;
    this._providers = providers;
    this.name = record.metadata.id || record.metadata.name;
    this.fullName = this.owner.id + ':' + this.name;
    this.scope = this._providers.getActiveScope();
    this.hooks = this.scope.hooks;

    this.ready = this.initialize();
  }

  /** Workflows don't have class-based hooks in the current design. */
  protected async initialize() {
    const { inputSchema } = this.record.metadata;
    warnOfSlowPatterns(`Workflow "${this.name}"`, { inputSchema }, this.scope);
  }

  getMetadata(): WorkflowMetadata {
    return this.record.metadata;
  }

  get providers(): ProviderRegistry {
    return this._providers;
  }
}
