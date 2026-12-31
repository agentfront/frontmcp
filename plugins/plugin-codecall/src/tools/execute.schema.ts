// file: libs/plugins/src/codecall/tools/execute.schema.ts
import { z } from '@frontmcp/lazy-zod';

import type { ResolvedCodeCallVmOptions } from '../codecall.symbol';
import { rapidEnumerationThresholdOf, resolveVmOptions } from '../providers/code-call.config';
import { unavailableGlobals } from '../security/script-policy';

/** Minimum script length - at least a simple callTool invocation */
const MIN_EXECUTE_SCRIPT_LENGTH = 'return callTool("a",{})'.length;

/** Names every script is refused, whatever the disabled lists hold, that a first script may reach for. */
const ALWAYS_BLOCKED_NAMES = ['require', 'fetch', 'setTimeout'];

/** Refused names a first script rarely uses: the refusal of a script that does names them. */
const RARELY_USED_NAMES = new Set([
  'eval',
  'Function',
  'AsyncFunction',
  'process',
  'global',
  'globalThis',
  'setInterval',
  'setImmediate',
]);

/** What a script may not use, with what to use instead. */
function blockedLineOf(vmOptions: ResolvedCodeCallVmOptions): string {
  const lacking = new Set(unavailableGlobals().map(({ name }) => name));
  const refused = new Set([...ALWAYS_BLOCKED_NAMES, ...vmOptions.disabledBuiltins, ...vmOptions.disabledGlobals]);
  const blocked = [
    ...(vmOptions.allowLoops ? [] : ['for (;;)']),
    'while',
    'function (use arrow functions)',
    ...(lacking.has('RegExp') ? ['regex (use string methods)'] : []),
    ...(lacking.has('Promise') ? ['Promise (use parallel(items, fn))'] : []),
    ...(vmOptions.allowConsole ? [] : ['console (use mcpLog(level, message))']),
    ...[...refused].filter((name) => !RARELY_USED_NAMES.has(name)),
  ];
  return `BLOCKED: ${blocked.join(', ')}`;
}

/** What the description adds with `review` on. */
const REVIEW_LINE =
  '\nREVIEW: the server checks each script and call first. needs_changes: fix what the findings say and send again';

/**
 * The `codecall.execute` description for the server's resolved `vm` options, for how long kept values last while `keep`
 * is on, and for whether its `review` is on: what a model needs for its first script. A result explains the rest: a
 * limit, a refusal, a pause.
 */
export function buildExecuteToolDescription(
  vmOptions: ResolvedCodeCallVmOptions,
  { keepTtlSeconds, reviewed = false }: { keepTtlSeconds?: number; reviewed?: boolean } = {},
): string {
  const loops = vmOptions.allowLoops ? 'for, for-of' : 'for-of';
  const disabled = new Set([...vmOptions.disabledBuiltins, ...vmOptions.disabledGlobals]);
  const globals = ['Map', 'Set', 'Math', 'JSON', 'Date'].filter((name) => !disabled.has(name));
  const consoleLine = vmOptions.allowConsole
    ? '\nLOGGING: console.log/info/warn/error/debug or mcpLog(level, message)'
    : '';
  const keepLine =
    keepTtlSeconds === undefined
      ? ''
      : `\nKEEP: await keep(name, value) keeps a value for your later scripts (${keepTtlSeconds}s); await recall(name) returns it`;
  return `Run a script in AgentScript, a safe JS subset, that calls several tools and returns one value.

API: await callTool('name', args) returns the tool's result, and throws if the tool fails
- With { throwOnError: false } as third argument it returns { success, data?, error?: { code, message } }

EXAMPLE:
const users = await callTool('users.list', { active: true });
const results = [];
for (const u of users.items) {
  const orders = await callTool('orders.list', { userId: u.id });
  results.push({ id: u.id, total: orders.items.reduce((s,o) => s + o.amount, 0) });
}
return results;

ALLOWED: ${[loops, 'arrow functions', 'array and string methods', ...globals, 'try/catch'].join(', ')}
${blockedLineOf(vmOptions)}${consoleLine}${keepLine}
LIMITS: ${vmOptions.timeoutMs / 1000}s, ${rapidEnumerationThresholdOf(vmOptions)} calls to one tool per 2s${reviewed ? REVIEW_LINE : ''}`;
}

export const executeToolDescription = buildExecuteToolDescription(resolveVmOptions());

export const executeToolInputSchema = {
  script: z
    .string()
    .min(MIN_EXECUTE_SCRIPT_LENGTH)
    .max(100 * 1024) // 100 KB
    .describe(
      'JavaScript code to execute in the sandbox. Must return a value (implicitly or via explicit return). Use callTool(name, input) to invoke tools.',
    ),
  allowedTools: z
    .array(z.string())
    .optional()
    .describe(
      'Optional whitelist of tool names that can be called from this script. If not provided, all indexed tools are available. Example: ["users.list", "billing.getInvoice"]',
    ),
};

export type ExecuteToolInput = z.infer<z.ZodObject<typeof executeToolInputSchema>>;

/**
 * Shared "payload" schemas
 */
const syntaxErrorPayloadSchema = z.object({
  message: z.string(),
  location: z
    .object({
      line: z.number(),
      column: z.number(),
    })
    .optional(),
});

const illegalAccessErrorPayloadSchema = z.object({
  message: z.string(),
  kind: z.union([
    z.literal('IllegalBuiltinAccess'),
    z.literal('DisallowedGlobal'),
    z.string(), // same as your original type: 'A' | 'B' | string
  ]),
});

const runtimeErrorPayloadSchema = z.object({
  source: z.literal('script'),
  message: z.string(),
  name: z.string().optional(),
});

const toolErrorPayloadSchema = z.object({
  source: z.literal('tool'),
  toolName: z.string(),
  message: z.string(),
  code: z.string().optional(),
});

const timeoutErrorPayloadSchema = z.object({
  message: z.string(),
});

/** A run paused before a call that did not run: `codecall.resume` with its `runId` runs it again from that call. */
export const pausedRunSchema = z.object({
  /** The call the run stopped before: its position in the run, from 1, and its tool. */
  call: z.object({ position: z.number(), tool: z.string() }),
  /** ISO 8601: after it, the run cannot be resumed. */
  expiresAt: z.string(),
});

/** What every result carries besides its status. */
const runFields = {
  /** The id of the run's record, set when one was kept. */
  runId: z.string().optional(),
  /** Set when the run paused before a call that did not run; resume it with `codecall.resume`. */
  paused: pausedRunSchema.optional(),
  /** A line per tool call (position, tool, outcome, duration, size), when the server's `trace.level` shows them. */
  trace: z.array(z.string()).optional(),
  /** The names the script kept with `keep()`, never their values. */
  kept: z.array(z.string()).optional(),
};

/** What a review found: the rule, what is wrong, where, and how to fix it. */
const reviewFindingSchema = z.object({
  rule: z.string(),
  message: z.string(),
  location: z.object({ line: z.number(), column: z.number() }).optional(),
  suggestion: z.string().optional(),
  toolName: z.string().optional(),
});

/** What a person approves for a `needs_approval` run to go ahead; see the review section of the README. */
const approvalReferenceSchema = z.object({
  /** Covers one call with these arguments in this script, for the caller and the review policy. */
  id: z.string(),
  toolName: z.string().optional(),
  argumentsHash: z.string().optional(),
  /** Covers any arguments of this tool in this script, up to the grant's `metadata.maxCalls` calls. */
  anyArgumentsId: z.string().optional(),
});

/**
 * Result variants
 */
export const codeCallOkResultSchema = z.object({
  status: z.literal('ok'),
  result: z.unknown(),
  logs: z.array(z.string()).optional(),
  ...runFields,
});

export const codeCallSyntaxErrorResultSchema = z.object({
  status: z.literal('syntax_error'),
  error: syntaxErrorPayloadSchema,
  ...runFields,
});

export const codeCallIllegalAccessResultSchema = z.object({
  status: z.literal('illegal_access'),
  error: illegalAccessErrorPayloadSchema,
  ...runFields,
});

export const codeCallRuntimeErrorResultSchema = z.object({
  status: z.literal('runtime_error'),
  error: runtimeErrorPayloadSchema,
  ...runFields,
});

export const codeCallToolErrorResultSchema = z.object({
  status: z.literal('tool_error'),
  error: toolErrorPayloadSchema,
  ...runFields,
});

export const codeCallTimeoutResultSchema = z.object({
  status: z.literal('timeout'),
  error: timeoutErrorPayloadSchema,
  ...runFields,
});

export const codeCallNeedsChangesResultSchema = z.object({
  status: z.literal('needs_changes'),
  findings: z.array(reviewFindingSchema),
  ...runFields,
});

export const codeCallNeedsApprovalResultSchema = z.object({
  status: z.literal('needs_approval'),
  reason: z.string(),
  approval: approvalReferenceSchema.optional(),
  findings: z.array(reviewFindingSchema).optional(),
  ...runFields,
});

export const codeCallDeniedResultSchema = z.object({
  status: z.literal('denied'),
  reason: z.string(),
  findings: z.array(reviewFindingSchema).optional(),
  ...runFields,
});

/** The review itself failed: the same script can be sent again. */
export const codeCallReviewFailedResultSchema = z.object({
  status: z.literal('review_failed'),
  error: z.object({ message: z.string() }),
  ...runFields,
});

/** An object whose keys the README gives: listed loosely, so tools/list stays small. */
export const looseObjectSchema = z.looseObject({});

const listedRunFields = {
  runId: z.string().optional(),
  paused: looseObjectSchema.optional(),
  trace: z.array(z.string()).optional(),
  kept: z.array(z.string()).optional(),
};

/**
 * The result as `tools/list` lists it: one variant for `ok`, one for the errors and one for the review's and the
 * budgets' decisions, with their nested objects loose. The variant schemas above give each result exactly.
 */
export const executeToolOutputSchema = z.union([
  z.object({ status: z.literal('ok'), result: z.unknown(), logs: z.array(z.string()).optional(), ...listedRunFields }),
  z.object({
    status: z.enum(['syntax_error', 'illegal_access', 'runtime_error', 'tool_error', 'timeout', 'review_failed']),
    error: z.looseObject({ message: z.string() }),
    ...listedRunFields,
  }),
  z.object({
    status: z.enum(['needs_changes', 'needs_approval', 'denied']),
    reason: z.string().optional(),
    findings: z.array(looseObjectSchema).optional(),
    approval: looseObjectSchema.optional(),
    ...listedRunFields,
  }),
]);

/**
 * Inferred types
 * (you can export whichever ones you actually need)
 */
export type CodeCallOkResult = z.infer<typeof codeCallOkResultSchema>;
export type CodeCallSyntaxErrorResult = z.infer<typeof codeCallSyntaxErrorResultSchema>;
export type CodeCallIllegalAccessResult = z.infer<typeof codeCallIllegalAccessResultSchema>;
export type CodeCallRuntimeErrorResult = z.infer<typeof codeCallRuntimeErrorResultSchema>;
export type CodeCallToolErrorResult = z.infer<typeof codeCallToolErrorResultSchema>;
export type CodeCallTimeoutResult = z.infer<typeof codeCallTimeoutResultSchema>;
export type CodeCallNeedsChangesResult = z.infer<typeof codeCallNeedsChangesResultSchema>;
export type CodeCallNeedsApprovalResult = z.infer<typeof codeCallNeedsApprovalResultSchema>;
export type CodeCallDeniedResult = z.infer<typeof codeCallDeniedResultSchema>;
export type CodeCallReviewFailedResult = z.infer<typeof codeCallReviewFailedResultSchema>;

export type CodeCallExecuteResult =
  | CodeCallOkResult
  | CodeCallSyntaxErrorResult
  | CodeCallIllegalAccessResult
  | CodeCallRuntimeErrorResult
  | CodeCallToolErrorResult
  | CodeCallTimeoutResult
  | CodeCallNeedsChangesResult
  | CodeCallNeedsApprovalResult
  | CodeCallDeniedResult
  | CodeCallReviewFailedResult;
