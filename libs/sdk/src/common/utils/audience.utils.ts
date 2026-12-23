import { qualifiedSubject } from '@frontmcp/auth/schemas';

import type { EventAudience, EventSubscriber } from '../interfaces/event.interface';

/** Whether a value is the one an audience names, or one of several. */
function isNamed(wanted: string | string[] | undefined, actual: string | undefined): boolean {
  if (wanted === undefined) return true;
  if (actual === undefined) return false;
  return Array.isArray(wanted) ? wanted.includes(actual) : wanted === actual;
}

/**
 * Whether the owner of a subscription is in the audience of a published event. `audience.sub` names a user as a rule on
 * `user.sub` does: one another issuer named by `qualifiedSubject(sub, { issuer })`.
 */
export function isInAudience(audience: EventAudience | undefined, subscriber: EventSubscriber): boolean {
  if (!audience) return true;
  const { any: anyOf, all: allOf } = audience.roles ?? {};
  const hasOneOf = !anyOf || anyOf.some((role) => subscriber.roles.includes(role));
  const hasEveryOf = !allOf || allOf.every((role) => subscriber.roles.includes(role));
  const sub = qualifiedSubject(subscriber.sub, { issuer: subscriber.principalIssuer });
  return isNamed(audience.sub, sub) && isNamed(audience.tenantId, subscriber.tenantId) && hasOneOf && hasEveryOf;
}
