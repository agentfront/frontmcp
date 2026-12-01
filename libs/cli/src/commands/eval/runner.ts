import type { ProjectClient } from '../../shared/project-server';
import type { EvalCase, EvalExpectation } from './eval-file';

export interface EvalToolDefinition {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface EvalModelToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface EvalMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: EvalModelToolCall[];
  toolCallId?: string;
  name?: string;
}

/** The SDK's `AgentLlmAdapter` as the runner uses it, so a scripted model can stand in for a provider. */
export interface EvalModel {
  completion(
    prompt: { system?: string; messages: EvalMessage[] },
    tools?: EvalToolDefinition[],
    options?: { signal?: AbortSignal },
  ): Promise<{ content: string | null; toolCalls?: EvalModelToolCall[] }>;
}

export interface EvalToolCall {
  name: string;
  args: Record<string, unknown>;
  result: string;
  isError: boolean;
}

export interface EvalRunResult {
  passed: boolean;
  calls: EvalToolCall[];
  failures: string[];
}

export interface EvalCaseReport {
  name: string;
  passed: number;
  runs: number;
  passRate: number;
  results: EvalRunResult[];
}

export interface EvalReport {
  ok: boolean;
  passRate: number;
  minPassRate: number;
  passed: number;
  runs: number;
  cases: EvalCaseReport[];
}

export interface EvalRunOptions {
  model: EvalModel;
  client: Pick<ProjectClient, 'callTool'>;
  tools: EvalToolDefinition[];
  system?: string;
  runs: number;
  maxSteps: number;
  timeoutMs: number;
  minPassRate: number;
  onCase?: (report: EvalCaseReport) => void;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Whether `actual` matches `expected`: objects match on the keys `expected` names, arrays item by item, other values
 * exactly; `{ $contains: text }` matches a string containing the text, any case, and `{ $regex: pattern }` a string
 * the pattern matches.
 */
export function matchesExpected(expected: unknown, actual: unknown): boolean {
  if (isPlainObject(expected) && typeof expected['$contains'] === 'string') {
    return typeof actual === 'string' && actual.toLowerCase().includes(expected['$contains'].toLowerCase());
  }
  if (isPlainObject(expected) && typeof expected['$regex'] === 'string') {
    return typeof actual === 'string' && new RegExp(expected['$regex']).test(actual);
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => matchesExpected(item, actual[index]))
    );
  }
  if (isPlainObject(expected)) {
    return (
      isPlainObject(actual) && Object.entries(expected).every(([key, value]) => matchesExpected(value, actual[key]))
    );
  }
  return Object.is(expected, actual);
}

/** Why the calls do not meet the expectation, or undefined when one of them does. */
function unmetBy(expectation: EvalExpectation, calls: EvalToolCall[]): string | undefined {
  const named = calls.filter((call) => call.name === expectation.tool);
  if (named.length === 0) {
    const called = calls.map((call) => call.name).join(', ') || 'none';
    return `expected a call to ${expectation.tool}; tools called: ${called}`;
  }
  const withArgs = named.filter((call) => matchesExpected(expectation.args ?? {}, call.args));
  if (withArgs.length === 0) {
    const sent = named.map((call) => JSON.stringify(call.args)).join(', ');
    return `${expectation.tool} was called with ${sent}, not ${JSON.stringify(expectation.args)}`;
  }
  const wanted = expectation.resultContains;
  if (wanted !== undefined && !withArgs.some((call) => call.result.toLowerCase().includes(wanted.toLowerCase()))) {
    return `the result of ${expectation.tool} does not contain ${JSON.stringify(wanted)}`;
  }
  return undefined;
}

/** The text a model reads of a tool result: its text content, then its structured content. */
function resultText(result: unknown): { text: string; isError: boolean } {
  const { content, structuredContent, isError } = (isPlainObject(result) ? result : {}) as {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  const texts = (content ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '');
  if (structuredContent !== undefined) texts.push(JSON.stringify(structuredContent));
  return { text: texts.length > 0 ? texts.join('\n') : JSON.stringify(result), isError: isError === true };
}

async function driveModel(evalCase: EvalCase, options: EvalRunOptions, signal: AbortSignal): Promise<EvalToolCall[]> {
  const calls: EvalToolCall[] = [];
  const messages: EvalMessage[] = [{ role: 'user', content: evalCase.prompt }];
  for (let step = 0; step < options.maxSteps && !signal.aborted; step++) {
    const completion = await options.model.completion({ system: options.system, messages }, options.tools, { signal });
    const toolCalls = completion.toolCalls ?? [];
    messages.push({ role: 'assistant', content: completion.content, toolCalls });
    if (toolCalls.length === 0) break;
    for (const toolCall of toolCalls) {
      if (signal.aborted) break;
      let outcome: { text: string; isError: boolean };
      try {
        outcome = resultText(await options.client.callTool(toolCall.name, toolCall.arguments));
      } catch (error) {
        outcome = { text: (error as Error).message, isError: true };
      }
      calls.push({ name: toolCall.name, args: toolCall.arguments, result: outcome.text, isError: outcome.isError });
      messages.push({ role: 'tool', content: outcome.text, toolCallId: toolCall.id, name: toolCall.name });
    }
  }
  return calls;
}

async function runOnce(evalCase: EvalCase, options: EvalRunOptions): Promise<EvalRunResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${options.timeoutMs} ms`));
    }, options.timeoutMs);
  });
  try {
    const calls = await Promise.race([driveModel(evalCase, options, controller.signal), timedOut]);
    const expectations = Array.isArray(evalCase.expect) ? evalCase.expect : [evalCase.expect];
    const failures = expectations
      .map((expectation) => unmetBy(expectation, calls))
      .filter((failure): failure is string => failure !== undefined);
    return { passed: failures.length === 0, calls, failures };
  } catch (error) {
    return { passed: false, calls: [], failures: [(error as Error).message] };
  } finally {
    clearTimeout(timer);
  }
}

/** Run every case `runs` times, one run after another, and gate the overall pass rate on `minPassRate`. */
export async function runEvalSuite(cases: EvalCase[], options: EvalRunOptions): Promise<EvalReport> {
  const reports: EvalCaseReport[] = [];
  for (const evalCase of cases) {
    const results: EvalRunResult[] = [];
    for (let run = 0; run < options.runs; run++) results.push(await runOnce(evalCase, options));
    const passed = results.filter((result) => result.passed).length;
    const report = { name: evalCase.name, passed, runs: options.runs, passRate: passed / options.runs, results };
    reports.push(report);
    options.onCase?.(report);
  }
  const passed = reports.reduce((sum, report) => sum + report.passed, 0);
  const runs = reports.reduce((sum, report) => sum + report.runs, 0);
  const passRate = passed / runs;
  return {
    ok: passRate >= options.minPassRate,
    passRate,
    minPassRate: options.minPassRate,
    passed,
    runs,
    cases: reports,
  };
}
