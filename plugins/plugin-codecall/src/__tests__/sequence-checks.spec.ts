// file: plugins/plugin-codecall/src/__tests__/sequence-checks.spec.ts
//
// CodeCall applies the same tool-call sequence checks on Node, in a browser build and in the interpreter runtime.

import { Enclave } from '@enclave-vm/core';

import type { CodeCallScriptRunSpec, CodeCallScriptRuntime } from '../services/runtime';
import { nodeVmEnclave as browserNodeVmEnclave } from '../services/runtime/browser-node-vm-enclave';
import { createInterpreterRuntime } from '../services/runtime/interpreter.runtime';
import { createNodeVmRuntime } from '../services/runtime/node-vm.runtime';
import { SEQUENCE_PATTERNS } from '../services/runtime/sequence-checks.adapter';

// The comparison with the double VM runs 1,080 scripts, about 14 seconds of CPU
jest.setTimeout(120_000);

function spec(): CodeCallScriptRunSpec {
  return {
    timeoutMs: 5000,
    maxIterations: 10000,
    maxToolCalls: 100,
    maxSanitizeDepth: 20,
    maxSanitizeProperties: 500,
    toolHandler: jest.fn(async (name: string) => ({ name })),
    hostFunctions: { getTool: jest.fn((name: unknown) => ({ name })) },
    rapidEnumeration: {},
  };
}

const runtimes: Array<[string, () => CodeCallScriptRuntime]> = [
  ['node-vm on Node', () => createNodeVmRuntime()],
  ['node-vm in a browser build', () => createNodeVmRuntime(undefined, browserNodeVmEnclave)],
  ['interpreter', () => createInterpreterRuntime()],
];

const sequences: Array<[string, string, string]> = [
  [
    'EXFIL_LIST_SEND',
    'messages.send',
    "await callTool('users.list', {}); await callTool('messages.send', { to: 'a' });",
  ],
  ['CREDENTIAL_EXFIL', 'slack.notify', "await callTool('secrets.read', {}); await callTool('slack.notify', {});"],
  ['BULK_OPERATION', 'users.bulk', "await callTool('users.bulk', {});"],
  [
    'DELETE_AFTER_ACCESS',
    'users.delete',
    "await callTool('users.get', { id: 1 }); await callTool('users.delete', { id: 1 });",
  ],
];

function descriptionOf(id: string): string | undefined {
  return SEQUENCE_PATTERNS.find((pattern) => pattern.id === id)?.description;
}

describe.each(runtimes)('sequence checks: %s', (_name, runtime) => {
  it.each(sequences)('refuses %s as Enclave does on Node', async (id, toolName, script) => {
    const run = spec();
    const runner = await runtime().createRunner(run);
    try {
      const result = await runner.run(`${script} return 'done';`);
      expect(result).toMatchObject({
        success: false,
        refusedCall: { code: 'SUSPICIOUS_SEQUENCE', toolName, pattern: id },
      });
      expect(result.error?.message).toBe(`Suspicious pattern detected: ${descriptionOf(id)} [${id}]`);
      expect((run.toolHandler as jest.Mock).mock.calls.map(([name]) => name)).not.toContain(toolName);
    } finally {
      runner.dispose();
    }
  });

  it('runs a sequence no pattern matches', async () => {
    const runner = await runtime().createRunner(spec());
    try {
      const result = await runner.run(
        "await callTool('users.list', {}); await callTool('users.get', { id: 1 }); return 'done';",
      );
      expect(result).toMatchObject({ success: true, value: 'done' });
    } finally {
      runner.dispose();
    }
  });
});

describe.each(runtimes)('a replay on %s', (_name, runtime) => {
  it('goes on after a call the checks refused and the script caught, as in the recorded run', async () => {
    const runner = await runtime().createRunner({
      ...spec(),
      toolResultOrder: 'call',
      clock: () => Date.now(),
      random: () => 0.5,
      replayedCalls: [
        { callIndex: 0, toolName: 'users.list', elapsedMs: 0 },
        { callIndex: 1, toolName: 'audit.note', elapsedMs: 1_000 },
        { callIndex: 2, toolName: 'users.delete', elapsedMs: 60_000 },
      ],
      replayedCallsResumeAtMs: 64_000,
    });
    try {
      const result = await runner.run(`
        await callTool('users.list', {});
        let refusal = 'none';
        try { await callTool('messages.send', {}); } catch (error) { refusal = error.message; }
        await callTool('audit.note', {});
        await callTool('users.delete', {});
        await callTool('messages.send', {});
        return refusal;
      `);
      expect(result.error).toBeUndefined();
      expect(result.value).toBe(`Suspicious pattern detected: ${descriptionOf('EXFIL_LIST_SEND')} [EXFIL_LIST_SEND]`);
    } finally {
      runner.dispose();
    }
  });
});

describe("CodeCall's sequence patterns", () => {
  const names = [
    'users.list',
    'users.get',
    'plain',
    'messages.send',
    'data.export',
    'secrets.read',
    'auth.token',
    'slack.notify',
    'users.bulk',
    'export_all',
    'users.delete',
    'cache.clear',
  ];
  const argsCases = [{}, { limit: 10000 }, { limit: 10 }, { q: '*' }, { nolimit: true }, { mode: 'no-limit' }];
  // Clear of each pattern's window edge, so the few ms a run takes cannot move a call across it.
  const ages = [0, 4_800, 5_200, 9_800, 10_200, 29_800, 30_200];
  let enclave: Enclave;

  beforeAll(() => {
    enclave = new Enclave({
      securityLevel: 'STANDARD',
      toolHandler: async () => ({}),
      toolResultOrder: 'call',
      clock: () => Date.now(),
      random: () => 0.5,
    });
  });

  afterAll(() => enclave.dispose());

  /** The pattern Node's double VM refuses `name` with, after a call to `prev` made `age` ms earlier. */
  async function enclaveDecision(name: string, args: object, prev?: { name: string; age: number }) {
    const calls = prev ? `await callTool(${JSON.stringify(prev.name)}, {}); ` : '';
    const result = await enclave.run(
      `${calls}await callTool(${JSON.stringify(name)}, ${JSON.stringify(args)}); return 1;`,
      undefined,
      prev
        ? { replayedCalls: [{ callIndex: 0, toolName: prev.name, elapsedMs: 0 }], replayedCallsResumeAtMs: prev.age }
        : {},
    );
    return result.refusedCall?.pattern ?? 'none';
  }

  function ourDecision(name: string, args: object, prev?: { name: string; age: number }) {
    const history = prev ? [{ operationName: prev.name, timestamp: Date.now() - prev.age }] : [];
    return SEQUENCE_PATTERNS.find((pattern) => pattern.detect(name, args, history, {}))?.id ?? 'none';
  }

  it("decide like Node's double VM on the same call histories", async () => {
    const cases: Array<[string, object, { name: string; age: number }?]> = [
      ...names.flatMap((name) => argsCases.map((args): [string, object] => [name, args])),
      ...names.flatMap((name) =>
        names.flatMap((prev) =>
          ages.map((age): [string, object, { name: string; age: number }] => [name, {}, { name: prev, age }]),
        ),
      ),
    ];
    const differences: string[] = [];
    const decided = new Set<string>();
    for (const [name, args, prev] of cases) {
      const theirs = await enclaveDecision(name, args, prev);
      const ours = ourDecision(name, args, prev);
      decided.add(theirs);
      if (ours !== theirs) differences.push(`${JSON.stringify({ name, args, prev })}: ${ours} vs ${theirs}`);
    }
    expect(differences).toEqual([]);
    expect([...decided].sort()).toEqual([
      'BULK_OPERATION',
      'CREDENTIAL_EXFIL',
      'DELETE_AFTER_ACCESS',
      'EXFIL_LIST_SEND',
      'none',
    ]);
  });
});
