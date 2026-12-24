import type { ScopeEntry } from '../common';
import { ResourceNotFoundError } from '../errors';
import { SkillResourceNotFoundError } from '../skill/errors/skill-resource-not-found.error';
import { isSkillUri } from '../skill/sep-2640/sep-2640.constants';

type SkillsScope = Pick<ScopeEntry, 'skills'>;

/** Whether `uri` is a `skill://` URI of a scope that serves skills. */
export function isServedSkillUri(scope: SkillsScope, uri: string | undefined): uri is string {
  return uri !== undefined && isSkillUri(uri) && scope.skills?.servesSkills?.() === true;
}

/** A missing resource; a `skill://` URI of a scope that serves skills answers `-32602`, as SEP-2640 requires. */
export function resourceNotFound(scope: SkillsScope, uri: string): ResourceNotFoundError {
  return isServedSkillUri(scope, uri) ? new SkillResourceNotFoundError(uri) : new ResourceNotFoundError(uri);
}
