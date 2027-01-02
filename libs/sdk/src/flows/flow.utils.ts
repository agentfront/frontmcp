import { depsOfClass, getMetadata, isClass, type Token } from '@frontmcp/di';

import { FlowKind, FrontMcpFlowTokens, type FlowMetadata, type FlowRecord, type FlowType } from '../common';
import { currentFlowName } from '../common/flow/flow-name.utils';
import { InvalidEntityError } from '../errors';

export function collectFlowMetadata(cls: FlowType): FlowMetadata<never> {
  const metadata = Object.entries(FrontMcpFlowTokens).reduce((collected, [key, token]) => {
    return Object.assign(collected, {
      [key]: getMetadata(token, cls),
    });
  }, {} as FlowMetadata<never>);
  return Object.assign(metadata, { name: currentFlowName(metadata.name) });
}

export function normalizeFlow(item: FlowType): FlowRecord {
  if (isClass(item)) {
    // read McpFlowMetadata from class
    const metadata = collectFlowMetadata(item);
    return { kind: FlowKind.CLASS_TOKEN, provide: item, metadata };
  }
  const name = (item as any)?.name ?? String(item);
  throw new InvalidEntityError('flow', name, 'a class or a flow object');
}

/**
 * For graph/cycle detection. Returns dependency tokens that should be graphed.
 * - CLASS_TOKEN: deps come from the class constructor
 */
export function flowDiscoveryDeps(rec: FlowRecord): Token[] {
  switch (rec.kind) {
    case FlowKind.CLASS_TOKEN:
      return depsOfClass(rec.provide, 'discovery');
  }
}
