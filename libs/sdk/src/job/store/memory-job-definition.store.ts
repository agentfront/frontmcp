import { type WorkflowDynamicRecord } from '../../common/records/workflow.record';
import { type JobDefinitionStore } from './job-definition.interface';

/**
 * In-memory implementation of JobDefinitionStore.
 * Definitions are lost on restart. Suitable for development.
 */
export class MemoryJobDefinitionStore implements JobDefinitionStore {
  private readonly workflows = new Map<string, WorkflowDynamicRecord>();

  async saveWorkflowDefinition(record: WorkflowDynamicRecord): Promise<void> {
    this.workflows.set(record.provide, { ...record });
  }

  async getWorkflowDefinition(wfId: string): Promise<WorkflowDynamicRecord | null> {
    return this.workflows.get(wfId) ?? null;
  }

  async listWorkflowDefinitions(): Promise<WorkflowDynamicRecord[]> {
    return [...this.workflows.values()];
  }

  async removeWorkflowDefinition(wfId: string): Promise<boolean> {
    return this.workflows.delete(wfId);
  }

  async dispose(): Promise<void> {
    this.workflows.clear();
  }
}
