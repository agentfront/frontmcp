import { z } from '@frontmcp/lazy-zod';
import { runInInputScope, type FrontMcpContext, type ScopeEntry } from '@frontmcp/sdk';
import { canonicalJson } from '@frontmcp/utils';

import { carryingExchangeOf } from '../runs/run-continuation';
import type { PendingApproval } from './run-review';

/** How many times one CodeCall request asks a person, through elicitation, to approve what it stopped at. */
export const MAX_APPROVALS_ASKED = 5;

/** The form a person answers to approve a call or a script. */
export const approvalAnswerSchema = z.object({ approve: z.boolean().describe('Allow it') });

/** The most characters of a call's arguments, or of a script, a question shows; nobody is asked about a longer one. */
export const MAX_SHOWN_CHARS = 8192;

/** What a `denied` adds when the approval cannot be shown to a person whole. */
export const NOT_SHOWN_REASON = 'it cannot be shown to a person in full here, so nobody was asked to approve it';

/** What a `denied` adds when the run cannot wait for the person's answer, which comes with the client's next request. */
export const NOT_PAUSED_REASON = 'the run could not be kept paused for the answer, so nobody was asked to approve it';

/** What a `denied` adds when a person approved, and a call beside the approved one keeps the run from going on. */
export const NOT_SETTLED_REASON =
  'a person approved it, but another call of the script did not end in time, so the approved one did not run';

/** What a `denied` adds when the script ran again with the person's answer, and needs an approval for another call. */
export const ANOTHER_CALL_REASON =
  'the script made another call when it ran again with the answer, so nobody was asked again; ' +
  'write the arguments of the call out in the script, and make its calls in the same order each time';

/** What a `denied` adds when the call's tool is no longer the one the approval is for, so there is nothing to ask. */
export const TOOL_GONE_REASON =
  'its tool was not found when a person was to be asked, so nobody was asked to approve it';

/** Characters that do not show as themselves: controls, format characters (bidirectional, zero-width), line separators. */
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** What a question shows of what it asks about: the call's tool as the server names it, and the script. */
export interface ApprovalSubject {
  /** The call's tool, resolved on the server: nobody is asked about a call without it. */
  tool?: { name: string; inputSchema: Readonly<Record<string, unknown>> | null };
  /** The script, shown when the whole of it needs approval. */
  script: string;
}

/** The request's exchange under protocol 2026-07-28, where a client declares elicitation per request. */
interface ElicitationExchange {
  getMrtrExchange?(): { supportsElicitation?(mode: 'form'): boolean } | undefined;
}

/** Whether the server may ask the client's user: elicitation is on, and the client declared it. */
export function clientCanElicit(scope: ScopeEntry, context: FrontMcpContext | undefined): boolean {
  if (scope.metadata.elicitation?.enabled !== true || !context) return false;
  const exchange = (context as ElicitationExchange).getMrtrExchange?.();
  if (exchange) return exchange.supportsElicitation?.('form') === true;
  return scope.notifications.getClientCapabilities(context.sessionId, context.authInfo)?.elicitation !== undefined;
}

const NAMED_ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** The text with each hidden character as a visible escape; `keepLayout` keeps line feeds and tabs. */
function visibleText(text: string, keepLayout = false): string {
  return text.replace(HIDDEN_CHARACTERS, (character) => {
    if (keepLayout && (character === '\n' || character === '\t')) return character;
    if (NAMED_ESCAPES[character]) return NAMED_ESCAPES[character];
    const code = character.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/** The arguments as canonical JSON, keys sorted, or undefined for a value JSON cannot hold. */
function argumentsTextOf(args: unknown): string | undefined {
  try {
    return visibleText(canonicalJson(args ?? null));
  } catch {
    return undefined;
  }
}

/** The top-level argument names the tool's input schema does not declare; a tool without one declares none. */
function undeclaredArgumentsOf(args: unknown, inputSchema: Readonly<Record<string, unknown>> | null): string[] {
  const properties = inputSchema === null ? {} : inputSchema['properties'];
  if (typeof properties !== 'object' || properties === null) return [];
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return [];
  const record = args as Record<string, unknown>;
  return Object.keys(record)
    .filter((name) => record[name] !== undefined && !Object.hasOwn(properties, name))
    .sort();
}

/**
 * The input scope a question about `pending` is asked in, inside `scope`, which names the run. On protocol 2026-07-28 the
 * answer comes with the request sent again: it is the answer to this approval, of this tool and these arguments, in this
 * run, and to no other.
 */
function approvalScopeOf({ reference }: PendingApproval, scope: string): string {
  return `${scope}/approval/${reference.id.split(':').at(-1)}`;
}

/**
 * Asks with `ask` about `pending` in the scope of {@link approvalScopeOf}, which names the question: the answer counts
 * also when the question has other words by then, such as the seconds until a budget resets.
 */
export function inApprovalScope<T>(
  context: FrontMcpContext | undefined,
  pending: PendingApproval,
  scope: string,
  ask: () => T,
): T {
  const approvalScope = approvalScopeOf(pending, scope);
  carryingExchangeOf(context)?.nameQuestion?.(approvalScope);
  return runInInputScope(approvalScope, ask);
}

/** The names a script calls tools by that are not the tools' own, for the question about the script. */
function otherNamesLineOf(otherNames: PendingApproval['otherNames'] = {}): string {
  const names = Object.entries(otherNames).map(
    ([name, tool]) => `${visibleText(JSON.stringify(name))} is ${visibleText(tool)}`,
  );
  return names.length > 0 ? `\n\nTools under another name: ${names.join(', ')}` : '';
}

/** What the person is asked: the reason, and the whole call or script it covers; undefined when that cannot be shown. */
export function approvalQuestionOf(
  reason: string,
  pending: PendingApproval,
  subject: ApprovalSubject,
): string | undefined {
  const asked = visibleText(reason);
  if (!pending.call) {
    const script = visibleText(subject.script, true);
    if (script.length > MAX_SHOWN_CHARS) return undefined;
    const otherNames = otherNamesLineOf(pending.otherNames);
    return `${asked}\n\nScript:\n${script}${otherNames}\n\nAllow this script to run? Approving it lets it run once.`;
  }
  const { tool } = subject;
  const argumentsText = tool && argumentsTextOf(pending.call.args);
  if (!tool || argumentsText === undefined || argumentsText.length > MAX_SHOWN_CHARS) return undefined;
  const undeclared = undeclaredArgumentsOf(pending.call.args, tool.inputSchema);
  const undeclaredLine =
    undeclared.length > 0
      ? `\nNot arguments of this tool: ${undeclared.map((name) => visibleText(JSON.stringify(name))).join(', ')}`
      : '';
  return (
    `${asked}\n\nTool: ${visibleText(tool.name)}\nArguments: ${argumentsText}${undeclaredLine}\n\n` +
    'Allow this call? Approving it lets it run once.'
  );
}
