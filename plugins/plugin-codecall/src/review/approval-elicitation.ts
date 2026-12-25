import { z } from '@frontmcp/lazy-zod';
import {
  performElicit,
  type ElicitResult,
  type FrontMcpContext,
  type FrontMcpLogger,
  type Reference,
  type ScopeEntry,
} from '@frontmcp/sdk';
import { canonicalJson, randomUUID, sha256Hex } from '@frontmcp/utils';

import { CodeCallBudgetStoreToken } from '../budgets/budget-store';
import { CodeCallApprovalLedgerToken } from './approval-ledger';
import type { PendingApproval } from './run-review';
import type { UsedAnswers } from './used-answers';

/** How many times one CodeCall request asks a person, through elicitation, to approve what it stopped at. */
export const MAX_APPROVALS_ASKED = 5;

/** The form a person answers to approve a call or a script. */
export const approvalAnswerSchema = z.object({ approve: z.boolean().describe('Allow it') });

/** The most characters of a call's arguments, or of a script, a question shows; nobody is asked about a longer one. */
export const MAX_SHOWN_CHARS = 8192;

/** What a `denied` adds when the approval cannot be shown to a person whole. */
export const NOT_SHOWN_REASON = 'it cannot be shown to a person in full here, so nobody was asked to approve it';

/** What a `denied` adds when the person was asked, and did not approve. */
const NOT_APPROVED_REASON = 'the person did not approve it';

/** What a `denied` adds when the server could not note the person's answer as used, so it could have counted twice. */
const NOT_COUNTED_REASON = "the server could not note that the person's answer was used, so the answer did not count";

/** What a `denied` adds when the run cannot wait for the person's answer. */
export const NOT_PAUSED_REASON = 'the run could not be kept paused for the answer, so nobody was asked to approve it';

/** What a `denied` adds when the script, run again with the person's answers, came to another call each time. */
export const CHANGED_REASON =
  'the script asked for another call each time it ran again with the answer, so nobody was asked again';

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

/** The request's exchange under protocol 2026-07-28: what the client declared, and the answers its retry brought. */
interface ApprovalExchange {
  supportsElicitation?(mode: 'form'): boolean;
  answerKeys?(): string[];
  forgetAnswer?(key: string): void;
}

/** The request's exchange; undefined under an older protocol, where the client is asked within the request. */
function exchangeOf(context: FrontMcpContext | undefined): ApprovalExchange | undefined {
  return (context as { getMrtrExchange?(): ApprovalExchange | undefined } | undefined)?.getMrtrExchange?.();
}

/** Whether the server may ask the client's user: elicitation is on, and the client declared it. */
export function clientCanElicit(scope: ScopeEntry, context: FrontMcpContext | undefined): boolean {
  if (scope.metadata.elicitation?.enabled !== true || !context) return false;
  const exchange = exchangeOf(context);
  if (exchange) return exchange.supportsElicitation?.('form') === true;
  return scope.notifications.getClientCapabilities(context.sessionId, context.authInfo)?.elicitation !== undefined;
}

/** Whether a person's answer comes with the client's next request (protocol 2026-07-28), which makes the call again. */
export function isAnsweredByRetry(context: FrontMcpContext | undefined): boolean {
  return exchangeOf(context) !== undefined;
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

function isYes(answer: ApprovalAnswer): boolean {
  return answer.status === 'accept' && answer.content?.approve === true;
}

/** How long an answer that comes with a client's retry counts after its question was asked. */
const ANSWER_COUNTS_MS = 24 * 60 * 60 * 1000;

/** What the key of a question about a budget starts with: once the budget's window is over, its call needs no approval. */
const BUDGET_QUESTION = 'approval-budget-';

/**
 * What the keys of the questions about `pending` start with on protocol 2026-07-28, where the answer comes with a retry
 * that may stop at another call: the approval (the script, the call's arguments, the budget) and the tool the call
 * reaches, so an answer counts for what the person was shown.
 */
function questionPrefixOf({ reference, call }: PendingApproval, { tool }: ApprovalSubject): string {
  const isOfBudget = call !== undefined && reference.anyArgumentsId === undefined;
  const kind = isOfBudget ? BUDGET_QUESTION : 'approval-';
  return `${kind}${sha256Hex(canonicalJson([reference.id, tool?.fullName ?? null]))}-`;
}

/** The key of a new question: when it is asked, and an id of its own, so its answer is told from every other one. */
function newQuestionKeyOf(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}-${randomUUID()}`;
}

/** Until when (epoch ms) the answer to the question `key` counts; 0 for a key no question has. */
function countsUntilOf(key: string, prefix: string): number {
  const [, askedAt] = /^([0-9a-z]{1,9})-[0-9a-f-]{36}$/.exec(key.slice(prefix.length)) ?? [];
  if (!key.startsWith(prefix) || askedAt === undefined) return 0;
  return Math.min(parseInt(askedAt, 36), Date.now()) + ANSWER_COUNTS_MS;
}

/** Where the server notes which answers were used: in the review's storage, or in the budgets' without a review. */
export function usedAnswersOf(context: { tryGet<T>(token: Reference<T>): T | undefined }): UsedAnswers | undefined {
  return (context.tryGet(CodeCallApprovalLedgerToken) ?? context.tryGet(CodeCallBudgetStoreToken))?.answers;
}

/** Asks a person for the approvals one run, or one `codecall:invoke`, waits for. */
export class ApprovalQuestions {
  /** The answers of a retry this request goes on with, by their question's key, with the claim it used each with. */
  private readonly used = new Map<string, string>();
  /** The approvals this request came to, as {@link questionPrefixOf} names them. */
  private readonly met = new Set<string>();

  constructor(
    private readonly tryGetContext: () => FrontMcpContext | undefined,
    /** Asks within the request, as the tool's own `this.elicit()`. */
    private readonly elicit: (question: string) => Promise<ApprovalAnswer>,
    /** Where the answers that came with a retry are noted once they were used. */
    private readonly answers: UsedAnswers | undefined,
    private readonly logger?: FrontMcpLogger,
  ) {}

  /** Why `pending`, shown as `question` (see {@link approvalQuestionOf}), is not approved; undefined once it is. */
  async refusalOf(question: string, pending: PendingApproval, subject: ApprovalSubject): Promise<string | undefined> {
    const exchange = exchangeOf(this.tryGetContext());
    if (!exchange) return isYes(await this.elicit(question)) ? undefined : NOT_APPROVED_REASON;
    const prefix = questionPrefixOf(pending, subject);
    this.met.add(prefix);
    const given = (exchange.answerKeys?.() ?? []).filter(
      (key) => !this.used.has(key) && countsUntilOf(key, prefix) > Date.now(),
    );
    for (const key of given) {
      if (!isYes(await this.elicitUnder(key, question))) return NOT_APPROVED_REASON;
    }
    try {
      for (const key of given) {
        const claim = await this.answers?.use(key, countsUntilOf(key, prefix));
        if (claim === undefined) continue;
        this.used.set(key, claim);
        return undefined;
      }
    } catch (error: unknown) {
      this.logger?.warn("codecall: could not note that a person's answer was used", {
        error: error instanceof Error ? error.message : String(error),
      });
      return NOT_COUNTED_REASON;
    }
    // An earlier answer to this very question, which another request used or which is too old: the script is the same
    const wasAnswered = (exchange.answerKeys?.() ?? []).some((key) => key.startsWith(prefix) && !this.used.has(key));
    if (!wasAnswered && this.hasChangedTwice(exchange)) return CHANGED_REASON;
    return this.askAnew(exchange, prefix, question);
  }

  /**
   * Whether the retry brings answers about two approvals this run did not come to. What a script reads may change once
   * while the person decides; a call whose arguments are new each time is never the one that was approved. Answers about
   * budgets count only toward {@link MAX_APPROVALS_ASKED}: the run does not come to them once their window is over.
   */
  private hasChangedTwice(exchange: ApprovalExchange): boolean {
    const answered = (exchange.answerKeys?.() ?? []).flatMap(
      (key) => /^approval-(?:budget-)?[0-9a-f]{64}-/.exec(key)?.[0] ?? [],
    );
    const unmet = [...new Set(answered)].filter((prefix) => !this.met.has(prefix));
    const ofReview = unmet.filter((prefix) => !prefix.startsWith(BUDGET_QUESTION));
    return ofReview.length > 1 || unmet.length >= MAX_APPROVALS_ASKED;
  }

  /** Gives back the answers this request used: it ends with a question, and the client's retry runs it from its start. */
  async giveBack(): Promise<void> {
    const used = [...this.used];
    this.used.clear();
    await Promise.allSettled(used.map(([key, claim]) => this.answers?.giveBack(key, claim)));
  }

  /**
   * Ends the request with a new question. The approval's earlier answers no longer count, and an answer under a place
   * among the questions is to one the tool asks itself once the call is approved: it is asked again then, too.
   */
  private async askAnew(exchange: ApprovalExchange, prefix: string, question: string): Promise<string | undefined> {
    for (const key of exchange.answerKeys?.() ?? []) {
      const isOutdated = (key.startsWith(prefix) && !this.used.has(key)) || key.startsWith('elicitation-');
      if (isOutdated) exchange.forgetAnswer?.(key);
    }
    await this.giveBack();
    return isYes(await this.elicitUnder(newQuestionKeyOf(prefix), question)) ? undefined : NOT_APPROVED_REASON;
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
