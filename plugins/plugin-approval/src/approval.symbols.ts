/**
 * Dependency injection symbols for ApprovalPlugin.
 *
 * @module @frontmcp/plugin-approval
 */

import type { Reference } from '@frontmcp/sdk';

import type { ApprovalContextResolver } from './approval.plugin';
import type { ApprovalAuditSink } from './audit/approval-audit';
import type { ExternalApprover } from './external/approval-decisions';
import type { ApprovalService } from './services/approval.service';
import type { ChallengeService } from './services/challenge.service';
import type { ApprovalStore } from './stores/approval-store.interface';

/**
 * Token for injecting the ApprovalStore.
 */
export const ApprovalStoreToken: Reference<ApprovalStore> = Symbol.for(
  'plugin:approval:store',
) as Reference<ApprovalStore>;

/**
 * Token for injecting the ApprovalService.
 */
export const ApprovalServiceToken: Reference<ApprovalService> = Symbol.for(
  'plugin:approval:service',
) as Reference<ApprovalService>;

/**
 * Token for injecting the ChallengeService (PKCE challenge management).
 */
export const ChallengeServiceToken: Reference<ChallengeService> = Symbol.for(
  'plugin:approval:challenge-service',
) as Reference<ChallengeService>;

/**
 * Token for the external approval system a call without an approval asks: present when `webhook.url` or
 * `recheck.url` is set.
 */
export const ExternalApproverToken: Reference<ExternalApprover> = Symbol.for(
  'plugin:approval:external-approver',
) as Reference<ExternalApprover>;

/** Token for the audit trail: present with `enableAudit: true`. */
export const ApprovalAuditToken: Reference<ApprovalAuditSink> = Symbol.for(
  'plugin:approval:audit',
) as Reference<ApprovalAuditSink>;

/** Token for `contextFrom`: present when the option is set. */
export const ApprovalContextResolverToken: Reference<ApprovalContextResolver> = Symbol.for(
  'plugin:approval:context-resolver',
) as Reference<ApprovalContextResolver>;
