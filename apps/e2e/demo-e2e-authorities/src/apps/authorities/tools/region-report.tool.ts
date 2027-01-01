import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = { region: z.string().optional() };
type Input = { region?: string };

/** For every region but the caller's own: a call names the region, and the caller's token names its own. */
@Tool({
  name: 'other-region-report',
  description: 'Reports on a region other than the one of the caller',
  inputSchema,
  authorities: {
    attributes: { conditions: [{ path: 'input.region', op: 'neq', value: { fromClaims: 'region' } }] },
  },
})
export class OtherRegionReportTool extends ToolContext {
  async execute({ region }: Input) {
    return { region };
  }
}

/** The same rule with a branch for a call that names no region: it reports on all but the caller's own. */
@Tool({
  name: 'other-regions-summary',
  description: 'Sums up the regions other than the one of the caller, or one of them',
  inputSchema,
  authorities: {
    anyOf: [
      { attributes: { conditions: [{ path: 'input.region', op: 'exists', value: false }] } },
      { attributes: { conditions: [{ path: 'input.region', op: 'neq', value: { fromClaims: 'region' } }] } },
    ],
  },
})
export class OtherRegionsSummaryTool extends ToolContext {
  async execute({ region }: Input) {
    return { region: region ?? 'all others' };
  }
}
