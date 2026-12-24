import { z } from '@frontmcp/lazy-zod';
import { performElicit, type ElicitResult, type FrontMcpContext, type ScopeEntry } from '@frontmcp/sdk';
import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import type { PendingApproval } from './run-review';

/** How many times one CodeCall request asks a person, through elicitation, to approve what it stopped at. */
export const MAX_APPROVALS_ASKED = 5;

/** The form a person answers to approve a call or a script. */
export const approvalAnswerSchema = z.object({ approve: z.boolean().describe('Allow it') });

/** The most characters of a call's arguments, or of a script, a question shows; nobody is asked about a longer one. */
export const MAX_SHOWN_CHARS = 8192;

/** What a `denied` adds when the approval cannot be shown to a person whole. */
export const NOT_SHOWN_REASON = 'it cannot be shown to a person in full here, so nobody was asked to approve it';

/** What a `denied` adds when the run cannot wait for the person's answer. */
export const NOT_PAUSED_REASON = 'the run could not be kept paused for the answer, so nobody was asked to approve it';

/** What a `denied` adds when a resumed run needs an approval whose answer would come with the client's next request. */
export const NOT_ASKED_ON_RESUME_REASON =
  'a resumed run cannot wait for the answer on this protocol, so nobody was asked to approve it';

/** Characters that do not show as themselves: controls, format characters (bidirectional, zero-width), line separators. */
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** What a question shows of what it asks about: the call's tool as the server names it, and the script. */
export interface ApprovalSubject {
  /** The call's tool, resolved on the server: nobody is asked about a call without it. */
  tool?: { name: string; fullName?: string; inputSchema: Readonly<Record<string, unknown>> | null };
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
  return scope.notifications.getClientCapabilities(context.sessionId)?.elicitation !== undefined;
}

/** Whether a person's answer comes with the client's next request (protocol 2026-07-28), which makes the call again. */
export function isAnsweredByRetry(context: FrontMcpContext | undefined): boolean {
  return (context as ElicitationExchange | undefined)?.getMrtrExchange?.() !== undefined;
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
    return `${asked}\n\nScript:\n${script}\n\nAllow this script to run? Approving it lets it run once.`;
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

type ApprovalAnswer = ElicitResult<z.infer<typeof approvalAnswerSchema>>;

/** Asks a person for the approvals one run, or one `codecall:invoke`, waits for. */
export class ApprovalQuestions {
  private readonly timesAsked = new Map<string, number>();

  constructor(
    private readonly tryGetContext: () => FrontMcpContext | undefined,
    /** Asks within the request, as the tool's own `this.elicit()`. */
    private readonly elicit: (question: string) => Promise<ApprovalAnswer>,
  ) {}

  /** Whether the person approves `pending`, shown as `question` (see {@link approvalQuestionOf}). */
  async isApproved(question: string, pending: PendingApproval, subject: ApprovalSubject): Promise<boolean> {
    const inputKey = this.nextKeyOf(pending, subject);
    const answer = isAnsweredByRetry(this.tryGetContext())
      ? await this.elicitUnder(inputKey, question)
      : await this.elicit(question);
    return answer.status === 'accept' && answer.content?.approve === true;
  }

  /**
   * The key of a question on protocol 2026-07-28, where the answer comes with a retry that may stop at another call: it
   * names the approval (the script, the call's arguments, the budget), the tool the call reaches, and which of the
   * approval's questions this is, so an answer counts for what the person was shown.
   */
  private nextKeyOf({ reference }: PendingApproval, { tool }: ApprovalSubject): string {
    const timesAsked = this.timesAsked.get(reference.id) ?? 0;
    this.timesAsked.set(reference.id, timesAsked + 1);
    return `approval-${sha256Hex(canonicalJson([reference.id, tool?.fullName ?? null, timesAsked]))}`;
  }

  /** Asks under `inputKey`: the request's exchange answers, or ends the request with the question. It has no session. */
  private elicitUnder(inputKey: string, question: string): Promise<ApprovalAnswer> {
    return performElicit(
      {
        sessionId: undefined,
        getClientCapabilities: () => undefined,
        tryGetContext: this.tryGetContext,
        entryName: 'codecall',
        entryInput: undefined,
        elicitationEnabled: true,
        inputKey,
      },
      question,
      approvalAnswerSchema,
    );
  }
}
