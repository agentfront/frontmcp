// file: plugins/plugin-codecall/src/security/script-policy.ts

import {
  ForbiddenLoopRule,
  getAgentScriptGlobals,
  JSAstValidator,
  UnknownGlobalRule,
  ValidationSeverity,
  type ValidationConfig,
  type ValidationContext,
  type ValidationIssue,
  type ValidationRule,
} from '@enclave-vm/ast';

import type { ResolvedCodeCallVmOptions } from '../codecall.symbol';
import { CODECALL_ENCLAVE_SECURITY_LEVEL } from '../providers/code-call.config';

type ScriptPolicyOptions = Pick<
  ResolvedCodeCallVmOptions,
  'allowLoops' | 'disabledBuiltins' | 'disabledGlobals' | 'allowConsole'
>;

interface AstNode {
  type: string;
  name?: string;
  computed?: boolean;
  loc?: { start: { line: number; column: number } };
  [key: string]: unknown;
}

/** The parses the sandbox tries, in its order: a script, a module, then the body of an async function. */
const PARSE_ATTEMPTS = [
  { wrap: (code: string) => code, sourceType: 'script', lineOffset: 0 },
  { wrap: (code: string) => code, sourceType: 'module', lineOffset: 0 },
  { wrap: (code: string) => `async function __temp__() {\n${code}\n}`, sourceType: 'script', lineOffset: 1 },
] as const;

/** How the sandbox's analysis of a script, which the rules of `review` read, parses it. */
const ANALYSIS_PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
} as const;

const NON_REFERENCE_KEYS = new Set(['type', 'loc', 'start', 'end', 'range', 'label']);

function isAstNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function isPropertyName(parent: AstNode | undefined, key: string): boolean {
  if (!parent || parent['computed']) return false;
  if (parent.type === 'MemberExpression') return key === 'property';
  return key === 'key' && ['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent.type);
}

function visitIdentifierReferences(
  node: AstNode,
  visit: (identifier: AstNode) => void,
  parent?: AstNode,
  key = '',
): void {
  if (node.type === 'Identifier') {
    if (!isPropertyName(parent, key)) visit(node);
    return;
  }
  for (const [childKey, child] of Object.entries(node)) {
    if (NON_REFERENCE_KEYS.has(childKey)) continue;
    const children = Array.isArray(child) ? child : [child];
    for (const childNode of children) {
      if (isAstNode(childNode)) visitIdentifierReferences(childNode, visit, node, childKey);
    }
  }
}

/** Refuses references to the globals it has messages for; a property or key with such a name is not one. */
class DisallowedGlobalsRule implements ValidationRule {
  readonly name = 'codecall-disallowed-globals';
  readonly description = 'Globals CodeCall scripts may not use';
  readonly defaultSeverity = ValidationSeverity.ERROR;
  readonly enabledByDefault = true;

  constructor(private readonly messages: ReadonlyMap<string, string>) {}

  validate(context: ValidationContext): void {
    visitIdentifierReferences(context.ast as unknown as AstNode, (identifier) => {
      const message = identifier.name === undefined ? undefined : this.messages.get(identifier.name);
      if (message === undefined) return;
      context.report({
        code: 'DISALLOWED_IDENTIFIER',
        message,
        location: identifier.loc ? { line: identifier.loc.start.line, column: identifier.loc.start.column } : undefined,
        data: { identifier: identifier.name },
      });
    });
  }
}

/** What a script uses instead of a regular expression, a literal or a `RegExp`. */
export const REGEX_ALTERNATIVE = 'use string methods such as includes, startsWith, split and replaceAll';

/**
 * Globals of JavaScript that models reach for, and what a script uses instead where AgentScript has none. Since
 * Enclave 2.21 AgentScript has `Set`, `Map`, `Error`, `TypeError` and `RangeError`.
 */
const ALTERNATIVES_TO_GLOBALS: ReadonlyArray<{ name: string; alternative: string }> = [
  { name: 'WeakMap', alternative: 'use a Map' },
  { name: 'WeakSet', alternative: 'use a Set' },
  { name: 'Symbol', alternative: 'use a string' },
  { name: 'RegExp', alternative: REGEX_ALTERNATIVE },
  { name: 'Promise', alternative: 'use parallel(items, (item) => callTool(name, args)) to run calls at once' },
  { name: 'structuredClone', alternative: 'use JSON.parse(JSON.stringify(value))' },
];

/** The globals of {@link ALTERNATIVES_TO_GLOBALS} the sandbox doesn't give CodeCall scripts. */
export function unavailableGlobals(): ReadonlyArray<{ name: string; alternative: string }> {
  const sandboxGlobals = new Set(getAgentScriptGlobals(CODECALL_ENCLAVE_SECURITY_LEVEL));
  return ALTERNATIVES_TO_GLOBALS.filter(({ name }) => !sandboxGlobals.has(name));
}

/**
 * Refuses a reference to a global the sandbox lacks, naming it as the script wrote it, with what to use instead.
 * A name the script declares itself (`const { Map } = data`) is the script's own and is left alone.
 */
class UnavailableGlobalsRule implements ValidationRule {
  readonly name = 'codecall-unavailable-globals';
  readonly description = 'Globals AgentScript does not have';
  readonly defaultSeverity = ValidationSeverity.ERROR;
  readonly enabledByDefault = true;
  private readonly globalReferences = new UnknownGlobalRule({ allowedGlobals: [], allowStandardGlobals: false });

  constructor(private readonly alternatives: ReadonlyMap<string, string>) {}

  validate(context: ValidationContext): void {
    this.globalReferences.validate({
      ...context,
      report: (issue) => {
        const name = issue.data?.['identifier'];
        const alternative = typeof name === 'string' ? this.alternatives.get(name) : undefined;
        if (alternative === undefined) return;
        context.report({
          code: 'DISALLOWED_IDENTIFIER',
          message: `${name} is not available in AgentScript; ${alternative}`,
          location: issue.location,
          data: { identifier: name },
        });
      },
    });
  }
}

const NO_TIMERS = 'a script has no timers, so await its calls';
const TOOLS_REACH_OUT = 'a script reaches what is outside it with callTool(name, args)';
const ARROW_FUNCTION = 'write the code in the script, with arrow functions';
const NO_GLOBAL_OBJECT = 'use names declared with const or let';

/** What a script uses instead of a global a list turns off; a name without an entry has nothing in its place. */
const ALTERNATIVES_TO_DISABLED: ReadonlyMap<string, string> = new Map([
  ['eval', ARROW_FUNCTION],
  ['Function', ARROW_FUNCTION],
  ['AsyncFunction', ARROW_FUNCTION],
  ['require', TOOLS_REACH_OUT],
  ['process', TOOLS_REACH_OUT],
  ['fetch', TOOLS_REACH_OUT],
  ['setTimeout', NO_TIMERS],
  ['setInterval', NO_TIMERS],
  ['setImmediate', NO_TIMERS],
  ['global', NO_GLOBAL_OBJECT],
  ['globalThis', NO_GLOBAL_OBJECT],
  ['Reflect', 'use Object.keys(value) and value[key]'],
  ['Proxy', 'use a plain object'],
]);

function withAlternative(name: string, refusal: string): string {
  const alternative = ALTERNATIVES_TO_DISABLED.get(name);
  return alternative === undefined ? refusal : `${refusal}; ${alternative}`;
}

/** Globals CodeCall scripts never get, whatever `vm.disabledBuiltins` and `vm.disabledGlobals` list. */
const ALWAYS_REFUSED_GLOBALS = ['Reflect', 'Proxy', 'globalThis'];

/** Why each refused global is refused; `console` is refused unless the server set `vm.allowConsole: true`. */
function disallowedGlobalMessages({
  disabledBuiltins,
  disabledGlobals,
  allowConsole,
}: ScriptPolicyOptions): Map<string, string> {
  const refusals: Array<[string, string]> = [
    ...ALWAYS_REFUSED_GLOBALS.map((name): [string, string] => [name, `${name} is not available in CodeCall scripts`]),
    ...disabledBuiltins.map((name): [string, string] => [name, `${name} is disabled by vm.disabledBuiltins`]),
    ...disabledGlobals.map((name): [string, string] => [name, `${name} is disabled by vm.disabledGlobals`]),
  ];
  const messages = new Map(refusals.map(([name, refusal]) => [name, withAlternative(name, refusal)]));
  if (!allowConsole) {
    messages.set(
      'console',
      'console is not available in CodeCall scripts unless vm.allowConsole is true; use mcpLog(level, message)',
    );
  }
  return messages;
}

function scriptPolicyRules(options: ScriptPolicyOptions): ValidationRule[] {
  const alternatives = new Map(unavailableGlobals().map(({ name, alternative }) => [name, alternative]));
  return [
    new DisallowedGlobalsRule(disallowedGlobalMessages(options)),
    new UnavailableGlobalsRule(alternatives),
    new ForbiddenLoopRule({
      allowFor: options.allowLoops,
      allowForOf: true,
      allowWhile: false,
      allowDoWhile: false,
      allowForIn: false,
      message: options.allowLoops
        ? 'Only for and for-of loops are allowed'
        : 'Only for-of loops are allowed (vm.allowLoops is false)',
    }),
  ];
}

/** Parses with the sandbox's own parser, which the plugin's `acorn` may differ from, and checks the rules given. */
async function readScript(
  code: string,
  parseOptions: NonNullable<ValidationConfig['parseOptions']>,
  rules: ValidationRule[] = [],
) {
  const tokenPlaces: string[] = [];
  const { parseError, issues } = await new JSAstValidator(rules).validate(code, {
    parseOptions: { ...parseOptions, onToken: ({ start, end }) => tokenPlaces.push(`${start}-${end}`) },
    preScan: { enabled: false },
  });
  return parseError ? undefined : { issues, tokenPlaces: tokenPlaces.join() };
}

const READ_TWO_WAYS: ValidationIssue = {
  code: 'AMBIGUOUS_SYNTAX',
  severity: ValidationSeverity.ERROR,
  message:
    'The script can be read in two ways: write a comment with // and not with <!--, ' +
    'put spaces between operators (a < !--b), and give no variable the name await',
};

/**
 * The places a script uses a loop `vm.allowLoops: false` turns off, a global `vm.disabledBuiltins` or
 * `vm.disabledGlobals` lists, `console` without `vm.allowConsole: true`, `Reflect`, `Proxy` or `globalThis`, or a
 * global the sandbox doesn't have (`Set`, `Promise`, ...), in the script's own lines. The sandbox takes no option for
 * the first three and has no advice for the last, so CodeCall checks before it runs the script, parsing it the way the
 * sandbox does. A script none of those parses accept is left to the sandbox, which fails on the same parse and reports
 * the syntax error. A script the sandbox runs as a module and its analysis reads with other tokens, or not at all, as
 * after `<!--`, which starts no comment in a module, is refused as a whole.
 */
export async function findScriptPolicyIssues(code: string, options: ScriptPolicyOptions): Promise<ValidationIssue[]> {
  const rules = scriptPolicyRules(options);
  for (const { wrap, sourceType, lineOffset } of PARSE_ATTEMPTS) {
    const run = await readScript(wrap(code), { ecmaVersion: 'latest', sourceType }, rules);
    if (!run) continue;
    if (lineOffset > 0) {
      return run.issues.map((issue) =>
        issue.location ? { ...issue, location: { ...issue.location, line: issue.location.line - lineOffset } } : issue,
      );
    }
    const analyzed = await readScript(code, ANALYSIS_PARSE_OPTIONS);
    const readAlike = analyzed ? analyzed.tokenPlaces === run.tokenPlaces : !code.includes('<!--');
    return readAlike ? run.issues : [READ_TWO_WAYS];
  }
  return [];
}
