import { z } from '@frontmcp/lazy-zod';
import { event } from '@frontmcp/sdk';

import { conformanceState } from '../conformance-upstream';

/** Test-only: an event a caller may read until the `conformance_revoke` tool revokes their access. */
export const conformanceGuarded = event({
  name: 'conformance.guarded',
  description: 'Test-only: readable until access is revoked',
  payloadSchema: { seq: z.number().int(), topic: z.string() },
  // Access is checked again with the authorities, every subscriptions.reauthorizeEveryMs
  authorities: { guards: [(context) => !conformanceState.revokedSubjects.has(context.user.sub ?? '')] },
});

/** Test-only: an event offered by webhook only. */
export const conformanceWebhookOnly = event({
  name: 'conformance.webhook-only',
  payloadSchema: { seq: z.number().int() },
  delivery: ['webhook'],
});

/** Test-only: an event offered by poll only. */
export const conformancePollOnly = event({
  name: 'conformance.poll-only',
  payloadSchema: { seq: z.number().int() },
  delivery: ['poll'],
});

/** Test-only: an event that registers each webhook subscription at an upstream, which can refuse it. */
export const conformanceRegistered = event({
  name: 'conformance.registered',
  description: 'Test-only: a subscription is registered at an upstream',
  inputSchema: { topic: z.string(), region: z.string().default('eu') },
  payloadSchema: { seq: z.number().int(), topic: z.string() },
  delivery: ['webhook'],
  match: (occurrence, args) => args.topic === occurrence.data.topic,
  onSubscribe() {
    if (conformanceState.refusedRegistrations === 0) return;
    conformanceState.refusedRegistrations -= 1;
    throw new Error('the test upstream refuses the registration');
  },
});

/** Test-only: an event no MCP client is offered, with an argument that travels in a header. */
export const conformanceAgentOnly = event({
  name: 'conformance.agent-only',
  inputSchema: { region: z.string().meta({ 'x-mcp-header': 'Region' }) },
  payloadSchema: { seq: z.number().int() },
  availableWhen: { surface: ['agent'] },
});
