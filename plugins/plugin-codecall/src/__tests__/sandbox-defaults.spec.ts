// file: plugins/plugin-codecall/src/__tests__/sandbox-defaults.spec.ts
//
// The options Enclave is made with when the server sets none: read where each runtime makes its Enclave, and held to
// the numbers of the README. A limit Enclave would otherwise choose itself fails here as a missing option.

import * as path from 'node:path';

import { readFile } from '@frontmcp/utils';

import type { CodeCallVmEnvironment } from '../codecall.symbol';
import { codeCallSidecarOptionsSchema, INTERPRETER_BUDGET_LIMITS, type CodeCallPluginOptions } from '../codecall.types';
import CodeCallConfig from '../providers/code-call.config';
import { SANDBOX_DEFAULTS, sidecarLimitsOf } from '../sandbox-defaults';
import EnclaveService, { type EnclaveRunReview } from '../services/enclave.service';
import { nodeVmEnclave as browserNodeVmEnclave } from '../services/runtime/browser-node-vm-enclave';
import { createInterpreterRuntime } from '../services/runtime/interpreter.runtime';
import type { NodeVmModule } from '../services/runtime/node-vm-enclave.types';
import { createNodeVmRuntime } from '../services/runtime/node-vm.runtime';

jest.setTimeout(30000);

const KIB = 1024;
const MIB = 1024 * KIB;

type Options = Record<string, unknown>;
type Runtime = 'node-vm' | 'interpreter' | 'page';

/** What `run` of a recorded Enclave answers. */
const ENDED = {
  success: true,
  value: null,
  stats: { duration: 0, toolCallCount: 0, iterationCount: 0, startTime: 0, endTime: 0 },
};

/** The options the runtime's Enclave, and the interpreter of a page, are made with for a script of this server. */
async function madeWith(
  runtime: Runtime,
  options: Partial<CodeCallPluginOptions> = {},
  review?: EnclaveRunReview,
): Promise<{ enclave: Options; adapter?: Options }> {
  const made: { enclave: Options; adapter?: Options } = { enclave: {} };
  class RecordedEnclave {
    static readonly capabilities = [
      'validated-agentscript',
      'host-functions',
      'rapid-enumeration',
      'sidecar',
      'review',
    ];
    constructor(enclaveOptions: Options) {
      made.enclave = enclaveOptions;
    }
    run = async () => ENDED;
    dispose = () => undefined;
  }
  class RecordedAdapter {
    constructor(adapterOptions: Options) {
      made.adapter = adapterOptions;
    }
    execute = async () => ENDED;
    dispose = () => undefined;
  }
  const module = {
    Enclave: RecordedEnclave,
    InterpreterAdapter: RecordedAdapter,
    REVIEW_ERROR_CODES: {},
  } as unknown as NodeVmModule;
  const vm = { preset: 'secure' as const, ...options.vm, ...(runtime === 'interpreter' && { runtime }) };
  const service = new EnclaveService(new CodeCallConfig({ ...options, vm }), undefined, {
    'node-vm': createNodeVmRuntime(async () => module, runtime === 'page' ? browserNodeVmEnclave : undefined),
    interpreter: createInterpreterRuntime(async () => ({ AgentScriptRunner: RecordedEnclave })),
  });
  const environment: CodeCallVmEnvironment = { callTool: jest.fn(), getTool: jest.fn() };
  const result = await service.execute('return null;', environment, undefined, review);
  expect(result.success).toBe(true);
  return made;
}

const SIDECAR = {
  enabled: true,
  maxTotalSize: 16 * MIB,
  maxReferenceSize: 4 * MIB,
  extractionThreshold: MIB,
  maxResolvedSize: 8 * MIB,
  maxTotalResolvedSize: 32 * MIB,
  allowComposites: false,
  maxReferenceCount: 500,
};

/** What every runtime states, with the `secure` preset and nothing else set. */
const EVERY_RUNTIME = {
  securityLevel: 'STANDARD',
  preset: 'agentscript',
  preScan: { preset: 'agentscript' },
  validate: true,
  transform: true,
  sanitizeStackTraces: true,
  toolBridge: { mode: 'string', maxPayloadBytes: 5 * MIB },
  timeout: 3500,
  maxToolCalls: 5000,
  maxIterations: 10_000,
  memoryLimit: MIB,
  maxSanitizeDepth: 50,
  maxSanitizeProperties: 2000,
  maxConsoleCalls: 1000,
  maxConsoleOutputBytes: MIB,
};

const NODE_VM = {
  ...EVERY_RUNTIME,
  adapter: 'vm',
  allowBuiltins: false,
  allowFunctionsInGlobals: true,
  realmGlobals: 'allowlist',
  toolCallGraceMs: 3500,
  maxGlobalFunctionCalls: 50_000,
  secureProxyConfig: {
    blockConstructor: true,
    blockPrototype: true,
    blockLegacyAccessors: true,
    proxyMaxDepth: 15,
    throwOnBlocked: true,
  },
};

const PARENT_VALIDATION = {
  validateOperationNames: true,
  maxOperationsPerSecond: 100,
  blockSuspiciousSequences: true,
  suspiciousPatterns: [],
  rapidEnumerationThreshold: 30,
  rapidEnumerationOverrides: {},
};

/** The options that hold a value: one that is undefined is one that is not set. */
function stated(options: Options): Options {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

describe('the options of the sandbox when the server sets none', () => {
  it('are all named by CodeCall on node-vm', async () => {
    const { enclave } = await madeWith('node-vm');

    expect(stated(enclave)).toEqual({
      ...NODE_VM,
      toolHandler: expect.any(Function),
      globals: { getTool: expect.any(Function) },
      doubleVm: { enabled: true, parentTimeoutBuffer: 1000, parentValidation: PARENT_VALIDATION },
    });
  });

  it('are all named by CodeCall on the interpreter', async () => {
    const { enclave } = await madeWith('interpreter');

    expect(stated(enclave)).toEqual({
      ...EVERY_RUNTIME,
      toolHandler: expect.any(Function),
      maxSteps: 1_000_000,
      maxCallDepth: 256,
      maxPendingCalls: 4096,
      hostFunctions: { getTool: expect.any(Function) },
      maxHostFunctionCalls: 50_000,
      rapidEnumeration: { threshold: 30, overrides: {} },
    });
  });

  it('are all named by CodeCall in a page, whose sequence checks are its own', async () => {
    const { enclave, adapter } = await madeWith('page');

    expect(stated(enclave)).toEqual({
      ...NODE_VM,
      toolHandler: expect.any(Function),
      globals: { getTool: expect.any(Function) },
      sandboxAdapter: expect.objectContaining({ execute: expect.any(Function) }),
      doubleVm: { parentValidation: {} },
    });
    expect(adapter).toEqual({
      maxSteps: 5_000_000,
      maxCallDepth: 256,
      maxPendingCalls: 4096,
      maxAllocationBytes: 64 * MIB,
    });
  });

  it.each(['node-vm', 'interpreter', 'page'] as const)('name every limit of the sidecar on %s', async (runtime) => {
    const sidecar = { enabled: true, maxScriptLengthWhenDisabled: null };

    expect((await madeWith(runtime, { sidecar })).enclave['sidecar']).toEqual(SIDECAR);
    expect((await madeWith(runtime)).enclave['sidecar']).toBeUndefined();
  });

  it.each(['node-vm', 'interpreter', 'page'] as const)('give a review hook 30 seconds on %s', async (runtime) => {
    const pre = async () => ({ decision: 'allow' as const });
    const reviewOf = async (hooks: EnclaveRunReview['hooks']) =>
      (await madeWith(runtime, {}, { hooks, context: {} })).enclave['review'];

    expect(await reviewOf({ pre })).toMatchObject({ timeoutMs: 30_000 });
    expect(await reviewOf({ pre, timeoutMs: 500 })).toMatchObject({ timeoutMs: 500 });
  });

  it('take the values the server sets', async () => {
    const { enclave } = await madeWith('node-vm', {
      vm: { preset: 'secure', memoryLimitBytes: 4 * MIB, rapidEnumerationThreshold: 5, maxToolCalls: 7 },
      sidecar: { enabled: true, allowComposites: true, maxResolvedSize: MIB, maxScriptLengthWhenDisabled: null },
    });

    expect(enclave).toMatchObject({
      memoryLimit: 4 * MIB,
      maxGlobalFunctionCalls: 70,
      doubleVm: { parentValidation: { rapidEnumerationThreshold: 5, maxOperationsPerSecond: 100 } },
      sidecar: { ...SIDECAR, allowComposites: true, maxResolvedSize: MIB },
    });
  });
});

describe('sidecarLimitsOf', () => {
  it("lowers a default to the server's own limit above it", () => {
    expect(sidecarLimitsOf({ maxTotalSize: MIB })).toMatchObject({
      maxTotalSize: MIB,
      maxReferenceSize: MIB,
      extractionThreshold: MIB,
      maxTotalResolvedSize: 2 * MIB,
    });
    expect(sidecarLimitsOf({ maxReferenceSize: KIB })).toMatchObject({ extractionThreshold: KIB });
  });
});

describe('the sidecar options', () => {
  const issuesOf = (sidecar: Options) =>
    codeCallSidecarOptionsSchema.safeParse(sidecar).error?.issues.map(({ path: at, message }) => [at[0], message]) ??
    [];

  it('refuse a string larger than all strings, and a threshold above the largest string', () => {
    expect(issuesOf({ enabled: true, maxReferenceSize: 32 * MIB })).toEqual([
      [
        'maxReferenceSize',
        'sidecar.maxReferenceSize (33554432) must be at most sidecar.maxTotalSize (16777216): raise sidecar.maxTotalSize with it',
      ],
    ]);
    expect(issuesOf({ enabled: true, extractionThreshold: 8 * MIB })).toEqual([
      [
        'extractionThreshold',
        'sidecar.extractionThreshold (8388608) must be at most sidecar.maxReferenceSize (4194304): raise sidecar.maxReferenceSize with it',
      ],
    ]);
  });

  it('accept limits raised together, one lowered alone, and any while the sidecar is off', () => {
    expect(issuesOf({ enabled: true, maxReferenceSize: 32 * MIB, maxTotalSize: 64 * MIB })).toEqual([]);
    expect(issuesOf({ enabled: true, maxTotalSize: 1000 })).toEqual([]);
    expect(issuesOf({ enabled: false, maxReferenceSize: 32 * MIB })).toEqual([]);
  });
});

describe('the README', () => {
  /** The rows of the table under a heading, as cells without backticks. */
  async function rowsUnder(heading: string): Promise<string[][]> {
    const readme = await readFile(path.resolve(__dirname, '../../README.md'));
    const section = readme.split(`\n### ${heading}\n`)[1]?.split('\n### ')[0] ?? '';
    const rows = section.split('\n').filter((line) => line.startsWith('|'));
    return rows.slice(2).map((row) =>
      row
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.replaceAll('`', '').trim()),
    );
  }

  /** `64 KiB`, `5,000`, `65536`, `false` as the values they name. */
  function valueOf(text: string): number | boolean {
    if (text === 'true' || text === 'false') return text === 'true';
    const [count, unit] = text.replaceAll(',', '').split(' ');
    return Number(count) * (unit === 'MiB' ? MIB : unit === 'KiB' ? KIB : 1);
  }

  it('names the default of every sidecar option', async () => {
    const documented = Object.fromEntries((await rowsUnder('Sidecar')).map(([name, value]) => [name, valueOf(value)]));
    const { maxReferenceCount: _fixed, ...defaults } = SANDBOX_DEFAULTS.sidecar;
    const off = codeCallSidecarOptionsSchema.parse(undefined);

    expect(documented).toEqual(
      Object.fromEntries(Object.entries({ ...off, ...defaults }).map(([name, value]) => [`sidecar.${name}`, value])),
    );
  });

  it('names every fixed limit', async () => {
    expect((await rowsUnder('Fixed limits')).map(([, value]) => valueOf(value))).toEqual([
      SANDBOX_DEFAULTS.maxIterationsPerLoop,
      SANDBOX_DEFAULTS.maxOperationsPerSecond,
      SANDBOX_DEFAULTS.hostFunctionCallsPerToolCall,
      SANDBOX_DEFAULTS.maxConsoleCalls,
      SANDBOX_DEFAULTS.maxConsoleOutputBytes,
      SANDBOX_DEFAULTS.maxToolPayloadBytes,
      SANDBOX_DEFAULTS.sidecar.maxReferenceCount,
    ]);
  });

  it("names the interpreter's budgets", async () => {
    const readme = await readFile(path.resolve(__dirname, '../../README.md'));
    for (const [name, { default: standard, max }] of Object.entries(INTERPRETER_BUDGET_LIMITS)) {
      const row = readme.split('\n').find((line) => line.startsWith(`| \`vm.${name}\``));
      const [, , documentedDefault, documentedMax] = (row ?? '').split('|').map((cell) => cell.trim());
      expect([name, valueOf(documentedDefault), valueOf(documentedMax)]).toEqual([name, standard, max]);
    }
  });
});

describe.each(['node-vm', 'interpreter'] as const)('a script with the sidecar on, on %s', (runtime) => {
  /** Runs a script whose `docs.read` answers with a text of this many characters. */
  async function runWith(sidecar: Options, length: number, script: string) {
    const taken: unknown[] = [];
    const config = new CodeCallConfig({
      vm: { preset: 'secure', runtime, timeoutMs: 20_000 },
      sidecar: { enabled: true, maxScriptLengthWhenDisabled: null, ...sidecar },
    });
    const callTool = (async (name: string, input: unknown) => {
      if (name === 'docs.read') return 'd'.repeat(length);
      taken.push((input as { text: string }).text.length);
      return 'saved';
    }) as CodeCallVmEnvironment['callTool'];
    const result = await new EnclaveService(config).execute(script, { callTool, getTool: () => undefined });
    return { result, taken };
  }

  const PASS_ON = "const doc = await callTool('docs.read', {});\nreturn await callTool('docs.measure', { text: doc });";

  it('reads a text under 1 MiB, and passes every text on to a tool', async () => {
    const script = `const doc = await callTool('docs.read', {});\nawait callTool('docs.measure', { text: doc });\nreturn doc.length;`;

    for (const length of [64 * KIB, 100 * KIB]) {
      const { result, taken } = await runWith({}, length, script);
      expect([result.result, taken]).toEqual([length, [length]]);
    }

    const outside = await runWith({}, MIB, PASS_ON);
    expect(outside.taken).toEqual([MIB]);
    expect(outside.result).toMatchObject({ success: true, result: 'saved' });
  });

  it('refuses a text over 4 MiB, and takes it with a higher sidecar.maxReferenceSize', async () => {
    const refused = await runWith({}, 4 * MIB + 1, PASS_ON);
    expect(refused.result.success).toBe(false);
    expect(refused.result.error?.message).toBe('Tool result could not be stored in the reference sidecar');
    expect(refused.taken).toEqual([]);

    const taken = await runWith({ maxReferenceSize: 8 * MIB }, 4 * MIB + 1, PASS_ON);
    expect(taken.result).toMatchObject({ success: true, result: 'saved' });
    expect(taken.taken).toEqual([4 * MIB + 1]);
  });

  it('joins a text to another string only with sidecar.allowComposites', async () => {
    const script = `const doc = await callTool('docs.read', {});\nreturn await callTool('docs.measure', { text: doc + '!' });`;

    const refused = await runWith({}, MIB, script);
    expect(refused.result.error?.message).toContain('Cannot concatenate reference IDs');
    expect(refused.taken).toEqual([]);

    const joined = await runWith({ allowComposites: true }, MIB, script);
    expect(joined.result.success).toBe(true);
    expect(joined.taken).toEqual([MIB + 1]);
  });
});

// The interpreter's runner takes no option for the limit of one second, so what it does is held here
describe.each(['node-vm', 'interpreter'] as const)('the checks on tool calls, on %s', (runtime) => {
  /** The error of a script that makes 110 calls to one tool, and the calls that reached it. */
  async function call110Times(vm: Partial<CodeCallPluginOptions['vm']> = {}) {
    const config = new CodeCallConfig({ vm: { preset: 'balanced', runtime, ...vm } });
    const callTool = jest.fn().mockResolvedValue('ok');
    const script = "for (let i = 0; i < 110; i++) { await callTool('step', {}); }";
    const { error } = await new EnclaveService(config).execute(script, { callTool, getTool: () => undefined });
    return { message: error?.message, calls: callTool.mock.calls.length };
  }

  it('end a script that calls one tool more than about 30 times', async () => {
    const { message, calls } = await call110Times();
    expect(message).toContain('[RAPID_ENUMERATION]');
    expect([30, 31]).toContain(calls);
  });

  it('end a script that makes more than 100 calls in one second', async () => {
    const { message, calls } = await call110Times({ rapidEnumerationThreshold: 1000 });
    expect(message).toContain('Operation rate limit exceeded (100 operations/second)');
    expect(calls).toBe(100);
  });
});
