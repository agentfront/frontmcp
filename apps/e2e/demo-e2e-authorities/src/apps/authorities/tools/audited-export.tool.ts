import type { AuthorityGuardFn } from '@frontmcp/auth';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** How many times the export's guard ran, read with `audited-export-guard-runs`. */
let guardRuns = 0;

/** A guard with a cost (a lookup, an audit record): it should run only for a caller the roles let through. */
const auditGuard: AuthorityGuardFn = async () => {
  guardRuns++;
  return true;
};

@Tool({
  name: 'audited-export',
  description: 'Export the audit log (admins only, behind an audit guard)',
  inputSchema: {},
  authorities: {
    roles: { any: ['admin'] },
    guards: [auditGuard],
  },
})
export default class AuditedExportTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    return { exported: true };
  }
}

@Tool({ name: 'audited-export-guard-runs', description: 'How many times the export guard ran', inputSchema: {} })
export class AuditedExportGuardRunsTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    return { guardRuns };
  }
}
