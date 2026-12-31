import { IdpError } from './idp.error';
import type { IdpClient, IdpPerson, IdpRule } from './idp.types';

interface PolicyRequest {
  client: IdpClient;
  person: IdpPerson;
  audience: string;
  resources: string[];
  scopes: string[];
}

/**
 * The scopes the rules allow this person, through this client, at this authorization server: those asked for that the
 * first matching rule names, or all of its scopes when none are asked for.
 */
export function grantedScopes(rules: IdpRule[], request: PolicyRequest): string[] {
  const rule = rules.find((candidate) => covers(candidate, request));
  if (!rule) throw new IdpError('invalid_target', 'no rule allows this client, person and target');
  if (rule.refuse) throw new IdpError(rule.refuse, 'the rule refuses this person');
  if (request.scopes.length === 0) return rule.scopes;
  const granted = request.scopes.filter((scope) => rule.scopes.includes(scope));
  if (granted.length === 0) throw new IdpError('invalid_scope', 'the rule allows none of these scopes');
  return granted;
}

function covers(rule: IdpRule, { client, person, audience, resources }: PolicyRequest): boolean {
  if (rule.clientId !== client.clientId || rule.audience !== audience) return false;
  if (rule.people && !rule.people.includes(person.login)) return false;
  return rule.resource === undefined || resources.every((resource) => resource === rule.resource);
}
