import { type FlowName } from '../metadata/flow.metadata';

/** Names a flow had before, each with its name now. */
const RENAMED_FLOWS: Readonly<Partial<Record<string, string>>> = {
  'handle:mcp-202607280728': 'handle:mcp-20260728',
};

/** The name a flow is registered under, for its name or one it had before. */
export function currentFlowName<Name extends FlowName>(name: Name): Name {
  return (Object.hasOwn(RENAMED_FLOWS, name) ? RENAMED_FLOWS[name] : name) as Name;
}
