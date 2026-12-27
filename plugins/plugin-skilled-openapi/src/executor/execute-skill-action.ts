// file: plugins/plugin-skilled-openapi/src/executor/execute-skill-action.ts
//
// Shared "run one skilled-OpenAPI operation" path: resolve → authorize →
// validate input → confirm (when `confirm` names it) → outbound HTTPS (vault
// creds injected) → validate output → structured envelope. The enclave
// codecall (`run_workflow`) calls this once per `callTool(actionId, input)` so
// a sandboxed AgentScript orchestrates the SAME authorized/validated
// operations a single direct call would run. Failures are
// returned as `{ ok:false, error }` envelopes, except a caller credential that
// isn't connected, which throws `ToolCredentialsRequiredError`.

import { checkValue, withRequiredDefaults, type McpOpenAPITool, type SchemaProblem } from '@frontmcp/adapters/openapi';
import { type SkillAuditWriteContext, type SkillAuditWriter } from '@frontmcp/adapters/skills';
import { redactCredentialText, type AuthoritiesResult } from '@frontmcp/auth';
import { InternalMcpError, type FrontMcpLogger } from '@frontmcp/sdk';
import { escapeControlCharacters, isProduction, redactSecrets } from '@frontmcp/utils';

import { type HiddenOpEntry, type OperationListings } from '../registry/hidden-op.registry';
import { type AuthorityGuard, type UnprotectedOpsPolicy } from '../security/authority-guard';
import { type VisibleListings } from '../security/skill-visibility';
import { type ConfirmOptions } from '../skilled-openapi.types';
import { needsConfirmation, type ConfirmAction } from './action-confirmation';
import { unknownActionError } from './action-outcome';
import type { CallerAuthInfo } from './credential-resolver';
import { credentialTextsOf, userInfoTextsOf } from './credential-texts';
import { executeOperation, type ExecutionResult, type OpenApiRuntimeDeps } from './openapi-runtime';
import { getCompiledOpSchemas } from './schema-cache';

/** Structured result envelope (the structured envelope the skill-action executor returns). */
export interface SkillActionResult {
  ok: boolean;
  status: number;
  data?: unknown;
  contentType?: string;
  error?: string;
}

/** How a call ended, with what production tells the caller of it in place of `error`, where that is set. */
type ActionEnd = SkillActionResult & Pick<ExecutionResult, 'publicError'>;

/** Dependencies the shared executor needs — all resolved from DI by the caller. */
export interface SkillActionDeps {
  config: {
    outbound: OpenApiRuntimeDeps['outbound'];
    /** Default-deny policy for ops with no required-authorities (C1/C3). */
    unprotectedOps: UnprotectedOpsPolicy;
    /** The actions that ask the user before their request. */
    confirm?: ConfirmOptions;
  };
  /** Decides, for an action `confirm` names, whether its request may be sent: the calling tool asks the user. */
  confirmAction: ConfirmAction;
  resolver: { resolve: OpenApiRuntimeDeps['resolver']['resolve'] };
  guard: AuthorityGuard;
  /** Which listings of an operation count for the caller: those whose skill the `skills:filter` flow shows them. */
  visibleListings: VisibleListings;
  logger: FrontMcpLogger;
  /** Opt-in tamper-evident audit (when `skillsConfig.audit.enabled`). */
  audit?: { writer: SkillAuditWriter; subject: string };
}

/** Compact one-line render of a schema's problems with a value for the envelope's `error` string. */
function formatProblems(problems: readonly SchemaProblem[]): string {
  if (!problems.length) return 'unspecified validation error';
  return problems
    .slice(0, 3)
    .map(({ path, message }) => `${path.join('.') || '<root>'}: ${message}`)
    .join('; ');
}

/** The input of one call: its rule judges it, the user confirms it, the audit records it and the request is built from it. */
interface CallInput {
  values: Record<string, unknown>;
  /** Why the operation's schema refuses the values; a refused call sends nothing. */
  problem?: string;
}

/** The most rounds of filling in defaults, each of which can bring an object with defaults of its own. */
const MAX_DEFAULT_ROUNDS = 32;

/**
 * The input with its schema's defaults filled in, and a required parameter it leaves out given its spec default, as
 * `buildRequest` sends it. A default is filled in and checked as a value of the caller is, so the values
 * hold every default of the request. An input the schema refuses is returned as given.
 */
function callInputOf(entry: HiddenOpEntry, input: Record<string, unknown>): CallInput {
  const schemas = getCompiledOpSchemas(entry.op);
  if (schemas.unreadable !== undefined) {
    return { values: input, problem: `a schema of the operation can't be read: ${schemas.unreadable}` };
  }
  let values = input;
  for (let round = 0; round < MAX_DEFAULT_ROUNDS; round++) {
    const checked = checkValue(schemas.input, values);
    if (!checked.ok) return { values: input, problem: formatProblems(checked.problems) };
    const operation = entry.op as unknown as Pick<McpOpenAPITool, 'mapper' | 'inputSchema'>;
    const filled = withRequiredDefaults(operation, checked.value as Record<string, unknown>);
    if (isSameJson(filled, values)) return { values: filled };
    values = filled;
  }
  return { values: input, problem: 'the defaults of its schema bring further defaults without end' };
}

/** Whether two inputs are the same JSON. One that isn't JSON, as the server's own code can pass, counts as settled. */
function isSameJson(one: Record<string, unknown>, other: Record<string, unknown>): boolean {
  try {
    return JSON.stringify(one) === JSON.stringify(other);
  } catch {
    return true;
  }
}

/** The listing a call runs under, and the guard's answer for it. */
export interface ActionAuthorization {
  entry: HiddenOpEntry;
  /** The input the guard judged, which is the one the call sends. */
  input: CallInput;
  result: AuthoritiesResult;
  /** Set when `skills:filter` hides every skill listing the operation: the call is answered as an unknown action. */
  hidden?: true;
}

/** The decision of a call no `confirm` rule names: it runs without asking. */
const NO_CONFIRMATION_REQUIRED = { confirmation: 'not_required' } as const;

/** Why the audit log records a call denied because `skills:filter` hides every skill listing its operation. */
const HIDDEN_SKILLS_REASON = 'skills:filter hides every skill that lists the action';

/**
 * Authorize a call to an operation that one or more skills list. Only the
 * listings whose skill the `skills:filter` flow shows the caller count, as in
 * discovery, and the caller must satisfy the operation's rule and the
 * skill-level rule of at least one of them. The call runs, and is audited,
 * under the first listing that admits the caller; when none does, the first
 * visible listing's denial is returned, and when none is visible, a `hidden` one.
 * Each rule reads the values the listing's request would be sent with ({@link callInputOf}).
 */
export async function authorizeAction(args: {
  listings: OperationListings;
  visibleListings: VisibleListings;
  guard: AuthorityGuard;
  unprotectedOps: UnprotectedOpsPolicy;
  authInfo: unknown;
  input: Record<string, unknown>;
}): Promise<ActionAuthorization> {
  const { listings, visibleListings, guard, unprotectedOps, authInfo, input } = args;
  const checkListing = async (entry: HiddenOpEntry): Promise<ActionAuthorization> => {
    const callInput = callInputOf(entry, input);
    const result = await guard.check({
      policy: entry.op.requiredAuthorities,
      skillPolicy: entry.skillRequiredAuthorities,
      isPublic: entry.op.public,
      unprotectedOps,
      authInfo: (authInfo ?? {}) as Parameters<AuthorityGuard['check']>[0]['authInfo'],
      input: callInput.values,
    });
    return { entry, input: callInput, result };
  };

  const [firstListing, ...otherListings] = await visibleListings(listings);
  if (!firstListing) {
    return {
      entry: listings[0],
      input: callInputOf(listings[0], input),
      result: { granted: false, deniedBy: HIDDEN_SKILLS_REASON, evaluatedPolicies: [] },
      hidden: true,
    };
  }
  const firstAnswer = await checkListing(firstListing);
  if (firstAnswer.result.granted) return firstAnswer;
  for (const entry of otherListings) {
    const answer = await checkListing(entry);
    if (answer.result.granted) return answer;
  }
  return firstAnswer;
}

/** A call that failed before its operation answered. */
function failed(error: string): SkillActionResult {
  return { ok: false, status: 0, error };
}

/**
 * What an operation answered as the result of its action: JSON that breaks the operation's output schema is a failure. A
 * text that is only too long to match with a pattern is none, as the request has been made.
 */
function actionResultOf(entry: HiddenOpEntry, answer: ExecutionResult, logger: FrontMcpLogger): ActionEnd {
  const { ok, status, data, contentType, error, publicError } = answer;
  const hasData = data !== undefined && data !== null;
  const described = contentType ? { contentType } : {};
  if (ok && hasData && (contentType ?? '').toLowerCase().includes('application/json')) {
    const checked = getCompiledOpSchemas(entry.op).checkAnswer(data);
    if (checked.unmatched) {
      const { pattern, path = '' } = checked.unmatched.pattern ?? {};
      const place = pattern === undefined ? '' : `, such as the pattern ${pattern} at ${path || '/'}`;
      const line = `the answer of action "${entry.op.operationId}" can take too long to match, so it was checked without the slow patterns of its output schema${place}, and without what depends on them`;
      logger.debug(`[skilled-openapi] ${escapeControlCharacters(line)}`);
    }
    if (!checked.ok) {
      const problem = `upstream response failed output schema: ${formatProblems(checked.problems)}`;
      return { ok: false, status, ...described, error: problem };
    }
  }
  return {
    ok,
    status,
    ...(hasData ? { data } : {}),
    ...described,
    ...(error ? { error } : {}),
    ...(publicError ? { publicError } : {}),
  };
}

/**
 * A failure with `[REDACTED]` where it repeats one of the credential texts, and where a reason that is not for the
 * caller, such as a resolver's error, has a text that looks like a credential.
 */
function withoutCredentials(failure: ActionEnd, credentials: string[]): ActionEnd {
  const { data, contentType, error, publicError } = failure;
  const redacted = (text: string): string => redactSecrets(text, credentials) as string;
  const redactedError = (text: string): string =>
    publicError === undefined ? redacted(text) : redactCredentialText(redacted(text));
  return {
    ...failure,
    ...(data === undefined ? {} : { data: redactSecrets(data, credentials) }),
    ...(contentType === undefined ? {} : { contentType: redacted(contentType) }),
    ...(error === undefined ? {} : { error: redactedError(error) }),
  };
}

/** The error a call ends with, as it is unless its message repeats one of the credential texts. */
function errorWithoutCredentials(error: unknown, credentials: string[]): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactSecrets(message, credentials) as string;
  return redacted === message ? error : new Error(redacted);
}

/**
 * Execute a single resolved skill action. `listings` are the pinned entries of
 * every skill that lists the operation (`HiddenOpRegistry.get`/`listingsOf`);
 * `authInfo` is the caller's verified auth context (see {@link authorizeAction}).
 */
export async function executeSkillAction(args: {
  listings: OperationListings;
  input: Record<string, unknown>;
  authInfo: CallerAuthInfo;
  /** Aborts the request in flight, and keeps one from starting, once the call it belongs to has ended. */
  signal?: AbortSignal;
  deps: SkillActionDeps;
}): Promise<SkillActionResult> {
  const { listings, input, authInfo, signal, deps } = args;
  const { config, resolver, guard, visibleListings, logger, audit } = deps;

  // 1) Authority check: the operation's rule and the rule of one listing skill
  //    the caller may see must both grant; a policy-less op is allowed/denied
  //    per `unprotectedOps` (C1/C2/C3).
  const authorization = await authorizeAction({
    listings,
    visibleListings,
    guard,
    unprotectedOps: config.unprotectedOps,
    authInfo,
    input: input ?? {},
  });
  const { entry, input: callInput, result: authResult } = authorization;

  // Audit context shared by every write; writes are detached (a slow/failing
  // audit backend must never block or fail the caller).
  let auditCtx: SkillAuditWriteContext = {
    subject: audit?.subject ?? 'anonymous',
    skillId: entry.skillId,
    actionId: entry.op.operationId,
    bundleId: entry.bundleId,
    bundleVersion: entry.bundleVersion,
    input: callInput.values,
  };
  const detach = (op: Promise<void> | undefined, phase: string): void => {
    op?.catch((e) => logger.warn(`[skill-audit] ${phase} write failed: ${e instanceof Error ? e.message : String(e)}`));
  };

  if (!authResult.granted) {
    const reason = authResult.deniedBy ?? 'policy not satisfied';
    detach(audit?.writer.writeAuthorityFail(auditCtx, { reason }), 'authority-fail');
    return failed(authorization.hidden ? unknownActionError(entry.op.operationId) : `authority denied: ${reason}`);
  }
  detach(audit?.writer.writeAuthorityPass(auditCtx), 'authority-pass');

  // The texts of the credentials in the service's URL, and of the request's, once it has any.
  const urlCredentials = userInfoTextsOf(entry.service.baseUrl);
  let credentials = urlCredentials;
  const auditFailure = (status: number, error: unknown): void =>
    detach(audit?.writer.writeHttpCallFailure(auditCtx, { status, error }), 'http-call-failure');

  // The one way out for a result from here on, whatever ended the call: the audit records what the caller gets, or the
  // reason that is not for the caller, and a failure of any kind repeats no credential to either of them.
  const end = (result: ActionEnd): SkillActionResult => {
    if (result.ok) {
      const { status, data: output = null } = result;
      detach(audit?.writer.writeHttpCallSuccess(auditCtx, { status, output }), 'http-call-success');
      return result;
    }
    const { publicError, ...failure } = withoutCredentials(result, credentials);
    const { status, error = `http call failed with status ${status}` } = failure;
    auditFailure(status, error);
    if (publicError === undefined) return failure;
    const { errorId } = new InternalMcpError(error);
    logger.warn(
      `[skilled-openapi] action "${entry.op.operationId}" failed (error ID: ${errorId}): ${escapeControlCharacters(error)}`,
    );
    return isProduction() ? { ...failure, error: `${publicError} (error ID: ${errorId})` } : failure;
  };

  // 2) An input the operation's schema refuses sends nothing.
  if (callInput.problem !== undefined) return end(failed(`input validation failed: ${callInput.problem}`));

  // 3) An action the `confirm` option names asks the user before its request; a refusal sends nothing.
  const decision = needsConfirmation(config.confirm, listings)
    ? await deps.confirmAction({ entry, input: callInput.values })
    : NO_CONFIRMATION_REQUIRED;
  auditCtx = { ...auditCtx, confirmation: decision.confirmation };
  if ('refusal' in decision) return end(failed(decision.refusal));

  // 4) Allowed hosts: ONLY the single service this op is bound to (B3).
  //    The credential injected below is the op's per-service vault credential;
  //    unioning every bundle service's host (the prior behavior) meant a
  //    credential for service A could egress to service B if a crafted input
  //    ever steered the request URL there. Least-privilege: the SSRF allowlist
  //    is exactly the one host whose credential we are about to attach.
  const allowedHosts = new Set<string>();
  try {
    allowedHosts.add(new URL(entry.service.baseUrl).hostname.toLowerCase());
  } catch {
    // malformed pinned service URL — SSRF guard will reject in executeOperation
  }

  const runtimeDeps: OpenApiRuntimeDeps = {
    outbound: config.outbound,
    resolver: { resolve: (ref, opts) => resolver.resolve(ref, opts) },
    allowedHosts,
    logger,
  };

  // 5) Execute the outbound call.
  let answer: ExecutionResult;
  try {
    answer = await executeOperation({
      entry,
      bundleId: entry.bundleId,
      input: callInput.values,
      authInfo,
      signal,
      onCredentials: (context) => {
        credentials = [...urlCredentials, ...credentialTextsOf(context)];
      },
      deps: runtimeDeps,
    });
  } catch (e) {
    const error = errorWithoutCredentials(e, credentials);
    auditFailure(0, error);
    throw error;
  }

  // 6) Validate a JSON answer against the op's output schema.
  return end(actionResultOf(entry, answer, logger));
}
