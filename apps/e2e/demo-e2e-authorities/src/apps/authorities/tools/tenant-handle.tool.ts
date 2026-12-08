import * as v from 'valibot';

import { Tool, ToolContext } from '@frontmcp/sdk';

/**
 * Where a handle points: it moves to another tenant after two lookups, as data shared with other writers can. A call
 * looks it up to decide whether the tool is hidden and to decide its rule; a third lookup would point elsewhere.
 */
let lookups = 0;
const tenantOfHandle = async (): Promise<string> => (lookups++ < 2 ? 'tenant-42' : 'tenant-99');

@Tool({
  name: 'tenant-handle',
  description: 'Reads the tenant a handle points to; its Valibot schema looks the handle up asynchronously',
  inputSchema: v.objectAsync({ tenantId: v.pipeAsync(v.string(), v.transformAsync(tenantOfHandle)) }),
  inputJsonSchema: { type: 'object', properties: { tenantId: { type: 'string' } }, required: ['tenantId'] },
  authorities: {
    attributes: {
      conditions: [{ path: 'claims.tenantId', op: 'eq', value: { fromInput: 'tenantId' } }],
    },
  },
})
export default class TenantHandleTool extends ToolContext {
  async execute(input: { tenantId: string }) {
    return { tenant: input.tenantId };
  }
}
