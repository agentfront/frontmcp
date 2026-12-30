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

import { type SkillAuditWriter } from '@frontmcp/adapters/skills';
import type { AuthoritiesResult } from '@frontmcp/auth';
import { safeParseInput } from '@frontmcp/lazy-zod';
import type { FrontMcpLogger } from '@frontmcp/sdk';

import { type HiddenOpEntry, type OperationListings } from '../registry/hidden-op.registry';
import { type AuthorityGuard, type UnprotectedOpsPolicy } from '../security/authority-guard';
import { type VisibleListings } from '../security/skill-visibility';
import { type ConfirmOptions } from '../skilled-openapi.types';
import { needsConfirmation, type ConfirmAction } from './action-confirmation';
import { unknownActionError } from './action-outcome';
import type { CallerAuthInfo } from './credential-resolver';
import { credentialTextsOf, userInfoTextsOf } from './credential-texts';
import { executeOperation, type OpenApiRuntimeDeps } from './openapi-runtime';
import { getCompiledOpSchemas } from './schema-cache';
import { redactSecrets } from './secret-values';

/** Structured result envelope (the structured envelope the skill-action executor returns). */
export interface SkillActionResult {
  ok: boolean;
  status: number;
  data?: unknown;
  contentType?: string;
  error?: string;
}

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

/** Compact one-line render of zod issues for the envelope's `error` string. */
function formatZodIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
  if (!issues.length) return 'unspecified validation error';
  return issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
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
/** The most characters of JSON that defaults add. Those of a schema that contains itself have no end. */
const MAX_DEFAULTS_LENGTH = 100_000;

/**
 * The input with its schema's defaults filled in, and a required parameter that is absent or `null` given its spec
 * default, as `buildRequest` sends it. An object that is a default gets its own ones too, however deep; where they
 * have no end, one level deep.
 */
export function callInputOf(entry: HiddenOpEntry, input: Record<string, unknown>): CallInput {
  const { inputFor } = getCompiledOpSchemas(entry.op);
  const rounds: Record<string, unknown>[] = [input];
  const longest = (jsonOf(input)?.length ?? 0) + MAX_DEFAULTS_LENGTH;
  while (rounds.length <= MAX_DEFAULT_ROUNDS) {
    const values = rounds[rounds.length - 1];
    const checked = safeParseInput(inputFor(values), values);
    if (!checked.success) return { values, problem: formatZodIssues(checked.error.issues) };
    const filled = withRequiredDefaults(entry, checked.data as Record<string, unknown>);
    const text = jsonOf(filled);
    const isTwice = rounds.push(filled) > 2;
    if (text === undefined ? isTwice : text === jsonOf(values)) return { values: filled };
    if (isTwice && text !== undefined && text.length > longest) break;
  }
  return { values: rounds[2] };
}

/** Undefined for an input that is no JSON, as the server's own code can pass. */
function jsonOf(input: Record<string, unknown>): string | undefined {
  try {
    return JSON.stringify(input);
  } catch {
    return undefined;
  }
}

function withRequiredDefaults(entry: HiddenOpEntry, input: Record<string, unknown>): Record<string, unknown> {
  const effective = { ...input };
  const properties = (entry.op.inputSchema['properties'] ?? {}) as Record<string, { default?: unknown } | null>;
  for (const mapper of entry.op.mapper) {
    if (mapper.security || !mapper.required) continue;
    const value = Object.hasOwn(effective, mapper.inputKey) ? effective[mapper.inputKey] : undefined;
    const specDefault = properties[mapper.inputKey]?.default;
    if ((value === undefined || value === null) && specDefault !== undefined) {
      effective[mapper.inputKey] = specDefault;
    }
  }
  return effective;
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
  const auditCtx = {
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
    const error = authorization.hidden ? unknownActionError(entry.op.operationId) : `authority denied: ${reason}`;
    return { ok: false, status: 0, error };
  }
  detach(audit?.writer.writeAuthorityPass(auditCtx), 'authority-pass');

  // 2) An input the operation's schema refuses sends nothing.
  if (callInput.problem !== undefined) {
    const error = `input validation failed: ${callInput.problem}`;
    detach(audit?.writer.writeHttpCallFailure(auditCtx, { status: 0, error }), 'http-call-failure');
    return { ok: false, status: 0, error };
  }

  // 3) An action the `confirm` option names asks the user before its request; a refusal sends nothing.
  const decision = needsConfirmation(config.confirm, listings)
    ? await deps.confirmAction({ entry, input: callInput.values })
    : NO_CONFIRMATION_REQUIRED;
  const decidedAuditCtx = { ...auditCtx, confirmation: decision.confirmation };
  if ('refusal' in decision) {
    const error = decision.refusal;
    detach(audit?.writer.writeHttpCallFailure(decidedAuditCtx, { status: 0, error }), 'http-call-failure');
    return { ok: false, status: 0, error };
  }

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

  // 5) Execute the outbound call. A failure repeats no credential of the request, whatever ended it.
  let credentials = userInfoTextsOf(entry.service.baseUrl);
  const withoutCredentials = <T>(value: T): T => redactSecrets(value, credentials) as T;
  let result: Awaited<ReturnType<typeof executeOperation>>;
  try {
    result = await executeOperation({
      entry,
      bundleId: entry.bundleId,
      input: callInput.values,
      authInfo,
      signal,
      onCredentials: (context) => {
        credentials = [...credentials, ...credentialTextsOf(context)];
      },
      deps: runtimeDeps,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const redacted = withoutCredentials(message);
    const error = redacted === message ? e : new Error(redacted);
    detach(audit?.writer.writeHttpCallFailure(decidedAuditCtx, { status: 0, error }), 'http-call-failure');
    throw error;
  }
  if (!result.ok) {
    const { data, contentType, error } = result;
    result = {
      ...result,
      data: withoutCredentials(data),
      contentType: withoutCredentials(contentType),
      error: withoutCredentials(error),
    };
  }
  if (!result.ok) {
    detach(
      audit?.writer.writeHttpCallFailure(decidedAuditCtx, {
        status: result.status,
        error: result.error ?? `http call failed with status ${result.status}`,
      }),
      'http-call-failure',
    );
  }

  // 6) Validate JSON response against the op's output schema; the audit records the outcome the caller gets.
  const isJsonResponse = (result.contentType ?? '').toLowerCase().includes('application/json');
  if (result.ok && isJsonResponse && result.data !== undefined && result.data !== null) {
    const outputParse = getCompiledOpSchemas(entry.op).outputFor(result.data).safeParse(result.data);
    if (!outputParse.success) {
      const problem = formatZodIssues(outputParse.error.issues);
      const error = withoutCredentials(`upstream response failed output schema: ${problem}`);
      detach(
        audit?.writer.writeHttpCallFailure(decidedAuditCtx, { status: result.status, error }),
        'http-call-failure',
      );
      return {
        ok: false,
        status: result.status,
        ...(result.contentType ? { contentType: withoutCredentials(result.contentType) } : {}),
        error,
      };
    }
  }
  if (result.ok) {
    detach(
      audit?.writer.writeHttpCallSuccess(decidedAuditCtx, { status: result.status, output: result.data ?? null }),
      'http-call-success',
    );
  }

  return {
    ok: result.ok,
    status: result.status,
    ...(result.data !== undefined && result.data !== null ? { data: result.data } : {}),
    ...(result.contentType ? { contentType: result.contentType } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}
