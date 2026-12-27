import type { ReviewFinding, ScriptAnalysis, ScriptLocation, ScriptToolCall } from '@enclave-vm/core/worker';

import type { CodeCallFilterToolAnnotations, CodeCallReviewRules } from '../codecall.types';
import { isKeptValueCall } from '../kept-values/kept-value-script';
import { argumentIssuesOf } from './input-schema-check';

/** A tool as the built-in rules read it. */
export interface ReviewedTool {
  name: string;
  /** Its full name `owner.name`; two tools share one only where two apps have one id, or one name and no id. */
  fullName: string;
  annotations?: Readonly<CodeCallFilterToolAnnotations>;
  /** The tool's input schema as JSON Schema, or null when it has none. */
  inputSchema: Readonly<Record<string, unknown>> | null;
}

/** What the rules need from the run: the tools this caller may reach, and whether a person can approve. */
export interface ReviewRulesContext {
  rules: CodeCallReviewRules;
  /** The tool for this name, or undefined when this caller's script may not call it; given a call's place, its tool. */
  toolOf(name: string, callIndex?: number): ReviewedTool | undefined;
  /** Whether the tool was withheld from the caller before any call: `availability` refuses it, whatever a call reaches. */
  isWithheld?(name: string, callIndex?: number): boolean;
  hasApprovalChannel: boolean;
}

/** A destructive call that runs only with an approval. */
export interface ApprovalCall {
  toolName: string;
  args: unknown;
  /** The full name of the tool `toolName` reaches: the approval is for that tool. */
  fullName?: string;
}

/** What the rules decided: a refusal, or the calls that need an approval before they run. */
export interface RulesVerdict {
  refusal?:
    | { decision: 'needs_changes'; findings: ReviewFinding[] }
    | { decision: 'denied'; reason: string; findings: ReviewFinding[] };
  approvalCalls: ApprovalCall[];
}

/** A call the rules judge by its tool's name; a call in a script also has its place. */
interface NamedCall {
  toolName: string;
  location?: ScriptLocation;
}

/** Enclave refuses an answer with more findings, or with a longer reason or text in a finding, as out of shape. */
const MAX_FINDINGS = 100;
export const MAX_TEXT_CHARS = 4096;
/** A script can name any string as a tool; a finding shows at most this much of it, the longest name it can call. */
const MAX_TOOL_NAME_CHARS = 256;

export const NO_APPROVAL_CHANNEL =
  'nobody can approve it here: the server has no Approval plugin, and cannot ask through elicitation, which is not ' +
  'enabled on the server or not supported by the client';

function locationOf(call: { location?: ScriptLocation } | undefined): Pick<ReviewFinding, 'location'> {
  return call?.location ? { location: { line: call.location.line, column: call.location.column } } : {};
}

export function shownNameOf(toolName: string): string {
  return toolName.slice(0, MAX_TOOL_NAME_CHARS);
}

/** As many findings as an answer can have, each with as much of its texts as fits: they can list what a schema allows. */
function shownFindings(findings: ReviewFinding[]): ReviewFinding[] {
  return findings.slice(0, MAX_FINDINGS).map(({ message, suggestion, ...finding }) => ({
    ...finding,
    message: message.slice(0, MAX_TEXT_CHARS),
    ...(suggestion !== undefined && { suggestion: suggestion.slice(0, MAX_TEXT_CHARS) }),
  }));
}

function needsChanges(findings: ReviewFinding[]): RulesVerdict {
  return { refusal: { decision: 'needs_changes', findings: shownFindings(findings) }, approvalCalls: [] };
}

function namesOf(analysis: ScriptAnalysis, indexes: readonly number[]): string {
  const names = indexes.map((index) => analysis.toolCalls[index]?.toolName ?? 'a computed tool');
  return [...new Set(names)].join(', ');
}

/** The built-in rules: in-process checks from tool annotations and input schemas, without a model. */
export class ReviewRules {
  private readonly tools = new Map<string, ReviewedTool | undefined>();

  constructor(private readonly context: ReviewRulesContext) {}

  /** The rules over a script before it runs, from its static analysis; `keep` and `recall` are not tool calls. */
  reviewScript(analysis: ScriptAnalysis): RulesVerdict {
    const namedCalls = analysis.toolCalls.filter(
      (call): call is ScriptToolCall & { toolName: string } =>
        Boolean(call.toolName) && !isKeptValueCall(call.toolName ?? ''),
    );
    const unavailable = this.unavailableFindings(namedCalls);
    if (unavailable.length > 0) return this.denial(unavailable);
    const noChannel = this.noApprovalChannelFindings(namedCalls);
    if (noChannel.length > 0) return this.denial(noChannel);
    const readThenSend = this.readThenSendFindings(analysis);
    if (readThenSend.length > 0 && this.context.rules.readThenSend === 'denied') return this.denial(readThenSend);
    const changes = [
      ...namedCalls.flatMap((call) => this.inputFindings(call.toolName, call.args ?? {}, this.isComplete(call), call)),
      ...readThenSend,
      ...this.fanOutFindings(analysis),
    ];
    if (changes.length > 0) return needsChanges(changes);
    const approvalCalls = namedCalls
      .filter((call) => this.isComplete(call) && this.isDestructive(call.toolName))
      .map((call) => this.approvalCallOf(call.toolName, call.args));
    return { approvalCalls };
  }

  /** The rules over the call at `callIndex`, with the arguments it really has; a `keep` or `recall` reaches no tool. */
  reviewCall(toolName: string, args: unknown, callIndex?: number): RulesVerdict {
    if (isKeptValueCall(toolName)) return { approvalCalls: [] };
    // The tool this call runs, which may have been replaced since the script was reviewed
    this.tools.set(toolName, this.context.toolOf(toolName, callIndex));
    const unavailable = this.unavailableFindings([{ toolName }], callIndex);
    if (unavailable.length > 0) return this.denial(unavailable);
    const noChannel = this.noApprovalChannelFindings([{ toolName }]);
    if (noChannel.length > 0) return this.denial(noChannel);
    const argumentRecord = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
    const changes = this.inputFindings(toolName, argumentRecord, true);
    if (changes.length > 0) return needsChanges(changes);
    return { approvalCalls: this.isDestructive(toolName) ? [this.approvalCallOf(toolName, args)] : [] };
  }

  private toolOf(name: string): ReviewedTool | undefined {
    if (!this.tools.has(name)) this.tools.set(name, this.context.toolOf(name));
    return this.tools.get(name);
  }

  private approvalCallOf(toolName: string, args: unknown): ApprovalCall {
    return { toolName, args, fullName: this.toolOf(toolName)?.fullName };
  }

  private denial(findings: ReviewFinding[]): RulesVerdict {
    const reason = [...new Set(findings.map((finding) => finding.message))].join('; ').slice(0, MAX_TEXT_CHARS);
    return { refusal: { decision: 'denied', reason, findings: shownFindings(findings) }, approvalCalls: [] };
  }

  private isComplete(call: ScriptToolCall): boolean {
    return call.args !== null && call.computedArgs.length === 0;
  }

  private isDestructive(toolName: string): boolean {
    return this.context.rules.destructive && this.toolOf(toolName)?.annotations?.destructiveHint === true;
  }

  private unavailableFindings(calls: readonly NamedCall[], callIndex?: number): ReviewFinding[] {
    if (!this.context.rules.availability) return [];
    return calls
      .filter((call) => !this.toolOf(call.toolName) || this.context.isWithheld?.(call.toolName, callIndex) === true)
      .map((call) => ({
        rule: 'unavailable-tool',
        message: `Tool "${shownNameOf(call.toolName)}" is not available to this script`,
        toolName: shownNameOf(call.toolName),
        ...locationOf(call),
      }));
  }

  private noApprovalChannelFindings(calls: readonly NamedCall[]): ReviewFinding[] {
    if (this.context.hasApprovalChannel) return [];
    return calls
      .filter((call) => this.isDestructive(call.toolName))
      .map((call) => ({
        rule: 'destructive-tool',
        message: `Tool "${call.toolName}" is destructive and needs a person's approval, but ${NO_APPROVAL_CHANNEL}`,
        toolName: call.toolName,
        ...locationOf(call),
      }));
  }

  private inputFindings(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    complete: boolean,
    call?: ScriptToolCall,
  ): ReviewFinding[] {
    const tool = this.toolOf(toolName);
    if (!this.context.rules.inputSchema || !tool) return [];
    return argumentIssuesOf(args, tool.inputSchema, complete).map((issue) => ({
      rule: 'input-schema',
      message: `${toolName}: ${issue.message}`,
      toolName,
      ...(issue.suggestion ? { suggestion: issue.suggestion } : {}),
      ...locationOf(call),
    }));
  }

  private readThenSendFindings(analysis: ScriptAnalysis): ReviewFinding[] {
    if (this.context.rules.readThenSend === false) return [];
    const findings: ReviewFinding[] = [];
    for (const flow of analysis.flows) {
      const source = flow.from === null ? undefined : analysis.toolCalls[flow.from];
      const target = analysis.toolCalls[flow.to];
      if (!source?.toolName || !target?.toolName) continue;
      if (this.toolOf(source.toolName)?.annotations?.readOnlyHint !== true) continue;
      if (this.toolOf(target.toolName)?.annotations?.openWorldHint !== true) continue;
      findings.push({
        rule: 'read-then-send',
        message: `The result of ${source.toolName} flows into the arguments of ${target.toolName}, which reaches outside this server`,
        suggestion: `Return what ${source.toolName} read instead, and let the user decide what ${target.toolName} sends`,
        toolName: target.toolName,
        ...locationOf(target),
      });
    }
    return findings;
  }

  private fanOutFindings(analysis: ScriptAnalysis): ReviewFinding[] {
    if (!this.context.rules.fanOut) return [];
    return analysis.bounds
      .filter((bound) => bound.withinBudget === false)
      .map((bound) => ({
        rule: 'fan-out',
        message: `A loop over the result of ${namesOf(analysis, bound.over)} calls ${namesOf(analysis, bound.calls)} with no bound below the call budget`,
        suggestion: 'Cut the items before the loop, for example with .slice(0, 20), or filter them first',
        ...locationOf(bound),
      }));
  }
}
