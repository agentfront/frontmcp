import { type } from 'arktype';

import { Workflow } from '@frontmcp/sdk';

@Workflow({
  name: 'plan-trip',
  description: 'Plans a trip; its input is an ArkType schema',
  inputSchema: type({ city: 'string >= 2', days: 'number' }),
  steps: [{ id: 'scale', jobName: 'scale-forecast' }],
})
export default class PlanTripWorkflow {}
