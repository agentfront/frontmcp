import { type WorkflowDynamicRecord } from '../../common/records/workflow.record';

/** The definitions of workflows registered at runtime. */
export interface JobDefinitionStore {
  saveWorkflowDefinition(record: WorkflowDynamicRecord): Promise<void>;
  getWorkflowDefinition(wfId: string): Promise<WorkflowDynamicRecord | null>;
  listWorkflowDefinitions(): Promise<WorkflowDynamicRecord[]>;
  removeWorkflowDefinition(wfId: string): Promise<boolean>;

  dispose(): Promise<void>;
}
