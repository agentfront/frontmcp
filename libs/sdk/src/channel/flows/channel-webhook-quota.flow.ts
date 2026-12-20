import { type z } from '@frontmcp/lazy-zod';

import {
  enforceGlobalRateLimit,
  Flow,
  FlowBase,
  FlowHooksOf,
  httpInputSchema,
  httpOutputSchema,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';

const plan = {
  pre: ['acquireQuota'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'channels:webhook-quota': FlowRunOptions<
      ChannelWebhookQuotaFlow,
      typeof plan,
      typeof httpInputSchema,
      typeof httpOutputSchema,
      z.ZodObject<Record<string, never>>
    >;
  }
}

const name = 'channels:webhook-quota' as const;
const { Stage } = FlowHooksOf(name);

/** `throttle.global` for a webhook channel's route, counted before the request is checked; no output means allowed. */
@Flow({
  name,
  plan,
  access: 'public',
  inputSchema: httpInputSchema,
  outputSchema: httpOutputSchema,
})
export default class ChannelWebhookQuotaFlow extends FlowBase<typeof name> {
  @Stage('acquireQuota')
  async acquireQuota() {
    await enforceGlobalRateLimit(this.scope, this.tryGetContext());
  }
}
