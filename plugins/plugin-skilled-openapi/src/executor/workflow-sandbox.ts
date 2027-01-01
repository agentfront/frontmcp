import type * as EnclaveAst from '@enclave-vm/ast';
import type { BrowserEnclave, BrowserEnclaveOptions } from '@enclave-vm/browser';
import type { InterpreterAdapter } from '@enclave-vm/core/worker';

import { SANDBOX_DEFAULTS } from '../sandbox-defaults';
import { isBrowserPage } from './browser-runtime';

/** The input key the options of a script's `callTool` travel under: each sandbox passes its tool handler two arguments. */
const CALL_OPTIONS_KEY = '__callToolOptions';

/** The script's `callTool(actionId, input, options)`, declared ahead of its program, folds the options into the input. */
const CALL_TOOL_PRELUDE = `async function callTool(actionId, input, options) {
  return __safe_callTool(actionId, options == null ? input : { ...input, ${CALL_OPTIONS_KEY}: options });
}`;

/** The globals a script may use, in every sandbox, as run_workflow's description says. */
const SCRIPT_GLOBALS = ['callTool', 'Math', 'JSON'];

/** What a script's `await callTool(actionId, input)` runs: the only way the script touches the outside world. */
export type WorkflowToolHandler = (
  actionId: string,
  scriptInput: Record<string, unknown> | undefined,
) => Promise<unknown>;

export interface WorkflowRunResult {
  success: boolean;
  value?: unknown;
  error?: { message: string };
  stats: { duration: number; toolCallCount: number; iterationCount: number };
}

/** Where a workflow's script runs: each sandbox has the same limits and gives `callTool` the same options. */
export interface WorkflowSandbox {
  /** The program the script runs as; throws for a script that doesn't parse. */
  compile(script: string): Promise<string>;
  run(program: string, toolHandler: WorkflowToolHandler): Promise<WorkflowRunResult>;
}

/** The iframe sandbox in a browser page, which has the DOM it needs, and the interpreter everywhere else. */
export function loadWorkflowSandbox(): Promise<WorkflowSandbox | { unavailable: string }> {
  return isBrowserPage() ? loadBrowserSandbox() : loadInterpreterSandbox();
}

/** A script's `callTool` input without the options folded into it, and whether a failed call throws. */
export function splitCallOptions(scriptInput: Record<string, unknown> | undefined): {
  input: Record<string, unknown>;
  throwOnError: boolean;
} {
  const { [CALL_OPTIONS_KEY]: options, ...input } = scriptInput ?? {};
  const quiet =
    typeof options === 'object' && options !== null && 'throwOnError' in options && options.throwOnError === false;
  return { input, throwOnError: !quiet };
}

async function loadInterpreterSandbox(): Promise<WorkflowSandbox | { unavailable: string }> {
  try {
    const ast = await import('@enclave-vm/ast');
    const { InterpreterAdapter } = await import('@enclave-vm/core/worker');
    return interpreterSandbox(ast, InterpreterAdapter);
  } catch {
    return unavailableSandbox('@enclave-vm/core');
  }
}

async function loadBrowserSandbox(): Promise<WorkflowSandbox | { unavailable: string }> {
  try {
    const ast = await import('@enclave-vm/ast');
    const { BrowserEnclave } = await import('@enclave-vm/browser');
    return browserSandbox(ast, BrowserEnclave);
  } catch {
    return unavailableSandbox('@enclave-vm/browser');
  }
}

function unavailableSandbox(sandboxPackage: string): { unavailable: string } {
  return {
    unavailable: `workflow execution unavailable: the @enclave-vm sandbox is not installed. Install ${sandboxPackage} and @enclave-vm/ast to enable run_workflow.`,
  };
}

/** The configuration of a run that the interpreter reads. `maxAllocationBytes` bounds its memory. */
function interpreterConfig() {
  const defaults = SANDBOX_DEFAULTS;
  return {
    timeout: defaults.timeoutMs,
    maxToolCalls: defaults.maxToolCalls,
    maxSanitizeDepth: defaults.maxResultDepth,
    maxSanitizeProperties: defaults.maxResultValues.interpreter,
    sanitizeStackTraces: true,
    toolBridge: { mode: 'string' as const, maxPayloadBytes: defaults.maxToolPayloadBytes },
    maxConsoleCalls: defaults.maxConsoleCalls,
    maxConsoleOutputBytes: defaults.maxConsoleOutputBytes,
  };
}

/** Every option of the page's sandbox. Its tool handler comes with the run. */
function pageOptions(): BrowserEnclaveOptions {
  const defaults = SANDBOX_DEFAULTS;
  return {
    securityLevel: defaults.securityLevel,
    preset: defaults.language,
    preScan: { preset: defaults.language },
    validate: true,
    transform: true,
    timeout: defaults.timeoutMs,
    toolCallGraceMs: defaults.toolCallGraceMs,
    maxToolCalls: defaults.maxToolCalls,
    maxIterations: defaults.maxIterationsPerLoop,
    memoryLimit: defaults.memoryLimitBytes,
    maxSanitizeDepth: defaults.maxResultDepth,
    maxSanitizeProperties: defaults.maxResultValues.page,
    sanitizeStackTraces: true,
    maxConsoleCalls: defaults.maxConsoleCalls,
    maxConsoleOutputBytes: defaults.maxConsoleOutputBytes,
    globals: {},
    toolNamespaces: {},
    allowFunctionsInGlobals: false,
    secureProxyConfig: { ...defaults.secureProxy },
    customSerializablePatterns: [],
    doubleIframe: {
      enabled: true,
      parentTimeoutBuffer: defaults.parentTimeoutBufferMs,
      parentValidation: {
        validateOperationNames: true,
        maxOperationsPerSecond: defaults.maxOperationsPerSecond,
        blockSuspiciousSequences: true,
        rapidEnumerationThreshold: defaults.rapidEnumerationThreshold,
        rapidEnumerationOverrides: {},
        suspiciousPatterns: [],
      },
    },
  };
}

function interpreterSandbox(ast: typeof EnclaveAst, Interpreter: typeof InterpreterAdapter): WorkflowSandbox {
  return {
    compile: async (script) => {
      await checkedProgram(ast, script);
      // No loop rewrite: the interpreter enforces its own step budget, and the loop helpers aren't in its scope.
      const program = ast.transformAgentScript(script, { transformLoops: false, additionalIdentifiers: ['callTool'] });
      return `${CALL_TOOL_PRELUDE}\n${program}`;
    },
    run: async (program, toolHandler) => {
      const adapter = new Interpreter({ ...SANDBOX_DEFAULTS.interpreter });
      const context = {
        config: interpreterConfig(),
        stats: { duration: 0, toolCallCount: 0, iterationCount: 0, startTime: 0 },
        abortController: new AbortController(),
        aborted: false,
        toolHandler,
      };
      // The context's config is typed as Enclave's full config, of which the interpreter reads these fields.
      return withinResultLimit(await adapter.execute(program, context as Parameters<typeof adapter.execute>[1]));
    },
  };
}

function browserSandbox(ast: typeof EnclaveAst, Enclave: typeof BrowserEnclave): WorkflowSandbox {
  return {
    compile: (script) => foldCallToolOptions(ast, script),
    run: async (program, toolHandler) => {
      const enclave = new Enclave(pageOptions());
      let toolCallCount = 0;
      const countedHandler: WorkflowToolHandler = (actionId, scriptInput) => {
        toolCallCount += 1;
        return toolHandler(actionId, scriptInput);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The page's sandbox leaves the time its calls take out of its own timeout
      const timedOut = new Promise<WorkflowRunResult>((resolve) => {
        const { timeoutMs } = SANDBOX_DEFAULTS;
        const result = () => ({
          success: false,
          error: { message: `Script execution timed out after ${timeoutMs}ms` },
          stats: { duration: timeoutMs, toolCallCount, iterationCount: 0 },
        });
        timer = setTimeout(() => resolve(result()), timeoutMs);
      });
      try {
        return withinResultLimit(await Promise.race([enclave.run(program, countedHandler), timedOut]));
      } finally {
        clearTimeout(timer);
        enclave.dispose();
      }
    },
  };
}

/** The run's result, or a failed one when its value is longer than an answer may be. */
function withinResultLimit(result: WorkflowRunResult): WorkflowRunResult {
  const { maxResultLength } = SANDBOX_DEFAULTS;
  if (!result.success || jsonLengthLeft(result.value, maxResultLength) >= 0) return result;
  const message = `the script returned more than ${maxResultLength} characters of JSON; return only what is needed`;
  return { success: false, error: { message }, stats: result.stats };
}

/**
 * What is left of `limit` characters after the value as JSON, or a negative number as soon as nothing is. A text or
 * list that the value names several times counts each time, as JSON writes it each time.
 */
function jsonLengthLeft(value: unknown, limit: number): number {
  if (typeof value === 'string') return value.length > limit ? -1 : limit - JSON.stringify(value).length;
  if (typeof value === 'bigint') return limit - String(value).length;
  // In a list, what JSON has no text for is null
  if (typeof value !== 'object' || value === null) return limit - (JSON.stringify(value) ?? 'null').length;
  const written = Array.isArray(value) ? undefined : Object.entries(value).filter(([, item]) => hasJson(item));
  const items: unknown[] = Array.isArray(value) ? value : (written ?? []).map(([, item]) => item);
  let left = limit - 2;
  for (const [index, item] of items.entries()) {
    if (index > 0) left -= 1;
    if (written) left = jsonLengthLeft(written[index][0], left) - 1;
    left = jsonLengthLeft(item, left);
    if (left < 0) return left;
  }
  return left;
}

/** Whether JSON writes a property with the value. */
function hasJson(value: unknown): boolean {
  return value !== undefined && typeof value !== 'function' && typeof value !== 'symbol';
}

/** The script as the program's `__ag_main`, its names as written; throws for one that doesn't parse or uses a global no sandbox has. */
async function checkedProgram(
  ast: typeof EnclaveAst,
  script: string,
): Promise<NonNullable<EnclaveAst.ValidationResult['ast']>> {
  const wrapped = ast.transformAgentScript(script, { transformCallTool: false, transformLoops: false });
  const unknownGlobalRule = new ast.UnknownGlobalRule({ allowedGlobals: SCRIPT_GLOBALS, allowStandardGlobals: false });
  const validator = new ast.JSAstValidator([unknownGlobalRule]);
  const { preScan, maxIssues } = SANDBOX_DEFAULTS.globalsCheck;
  const checks = { preScan: { preset: preScan }, maxIssues };
  const { ast: program, parseError, preScanError, issues } = await validator.validate(wrapped, checks);
  if (!program) throw parseError ?? preScanError ?? new Error('the script could not be parsed');
  const unknownGlobalIssues = issues.filter((issue) => issue.code === 'UNKNOWN_GLOBAL');
  const unknownGlobals = new Set(unknownGlobalIssues.map((issue) => issue.data?.['identifier']).filter(isString));
  if (unknownGlobals.size > 0) throw new Error(unavailableGlobalsMessage([...unknownGlobals]));
  return program;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function unavailableGlobalsMessage(names: string[]): string {
  const subject = names.map((name) => `\`${name}\``).join(', ');
  const verb = names.length === 1 ? "isn't" : "aren't";
  return `${subject} ${verb} available in run_workflow. A script reaches the API only through \`callTool(actionId, input)\`, and can use \`Math\` and \`JSON\`.`;
}

/** The browser sandbox hands its tool handler the input alone, so each call's options are moved into it, as the prelude does. */
async function foldCallToolOptions(ast: typeof EnclaveAst, script: string): Promise<string> {
  const program = await checkedProgram(ast, script);
  foldOptionsOfCalls(program);
  return ast.generateCode(program);
}

interface SyntaxNode {
  type: string;
  [field: string]: unknown;
}

function isSyntaxNode(value: unknown): value is SyntaxNode {
  return typeof value === 'object' && value !== null && typeof (value as Partial<SyntaxNode>).type === 'string';
}

function isCallToolWithOptions(node: SyntaxNode): node is SyntaxNode & { arguments: SyntaxNode[] } {
  const { callee, arguments: callArguments } = node;
  return (
    node.type === 'CallExpression' &&
    isSyntaxNode(callee) &&
    callee.type === 'Identifier' &&
    callee['name'] === 'callTool' &&
    Array.isArray(callArguments) &&
    callArguments.length === 3 &&
    callArguments.every((argument) => isSyntaxNode(argument) && argument.type !== 'SpreadElement')
  );
}

/** Rewrites each `callTool(actionId, input, options)` in the tree to `callTool(actionId, { ...input, __callToolOptions: options })`. */
function foldOptionsOfCalls(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(foldOptionsOfCalls);
    return;
  }
  if (!isSyntaxNode(node)) return;
  Object.values(node).forEach(foldOptionsOfCalls);
  if (!isCallToolWithOptions(node)) return;
  const [actionId, input, options] = node.arguments;
  const optionsProperty = {
    type: 'Property',
    kind: 'init',
    key: { type: 'Identifier', name: CALL_OPTIONS_KEY },
    value: options,
    computed: false,
    method: false,
    shorthand: false,
  };
  node.arguments = [
    actionId,
    { type: 'ObjectExpression', properties: [{ type: 'SpreadElement', argument: input }, optionsProperty] },
  ];
}
