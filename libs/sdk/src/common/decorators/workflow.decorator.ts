import 'reflect-metadata';

import { frontMcpWorkflowMetadataSchema, type WorkflowMetadata } from '../metadata/workflow.metadata';
import { extendedWorkflowMetadata, FrontMcpWorkflowTokens } from '../tokens';
import { PARSE_ONCE } from '../utils/parse-once';

/**
 * Decorator that marks a class as a Workflow and provides metadata.
 */
function FrontMcpWorkflow(providedMetadata: WorkflowMetadata): ClassDecorator {
  return (target: any) => {
    const metadata = frontMcpWorkflowMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    Reflect.defineMetadata(FrontMcpWorkflowTokens.type, true, target);
    const extended = {};
    for (const property in metadata) {
      if (FrontMcpWorkflowTokens[property]) {
        Reflect.defineMetadata(FrontMcpWorkflowTokens[property], metadata[property], target);
      } else {
        extended[property] = metadata[property];
      }
    }
    Reflect.defineMetadata(extendedWorkflowMetadata, extended, target);
  };
}

/**
 * Function builder for creating workflows declaratively.
 */
function frontMcpWorkflow(providedMetadata: WorkflowMetadata): () => void {
  const metadata = frontMcpWorkflowMetadataSchema.parse(providedMetadata, PARSE_ONCE);
  const workflowFunction = function () {
    return metadata;
  };
  Object.assign(workflowFunction, {
    [FrontMcpWorkflowTokens.type]: 'value-workflow',
    [FrontMcpWorkflowTokens.metadata]: metadata,
  });
  return workflowFunction;
}

export { FrontMcpWorkflow, FrontMcpWorkflow as Workflow, frontMcpWorkflow, frontMcpWorkflow as workflow };
