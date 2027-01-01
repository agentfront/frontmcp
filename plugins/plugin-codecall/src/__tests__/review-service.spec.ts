import type { PreReviewInput, ReviewDecision } from '@enclave-vm/core/worker';

import type { ToolEntry } from '@frontmcp/sdk';
import { createRootStorage, MemoryStorageAdapter } from '@frontmcp/utils';

import { codeCallReviewOptionsSchema } from '../codecall.types';
import CodeCallConfig from '../providers/code-call.config';
import { approvalQuestionOf, clientCanElicit, MAX_SHOWN_CHARS } from '../review/approval-elicitation';
import { CodeCallApprovalLedger } from '../review/approval-ledger';
import { createRunReview, reviewContextOf, type RunReviewCaller } from '../review/create-run-review';
import { ReviewApprovals, type ApprovalServiceView } from '../review/review-approvals';
import { invocationScriptOf, reviewInvocation } from '../review/review-invocation';
import { reviewDecisionOf, reviewResultOf } from '../review/review-result';
import CodeCallReviewService, { type EnclaveReviewerFactories } from '../review/review.service';
import { RunReview } from '../review/run-review';
import { RunJournal } from '../runs/run-journal';
import { checkCodeCallToolAccess } from '../security';

// Loading an Enclave entry for the first time in a test worker takes a few seconds.
jest.setTimeout(30000);

function reviewOptions(input: Record<string, unknown> = {}) {
  return codeCallReviewOptionsSchema.parse(input);
}

function fakeFactories(): EnclaveReviewerFactories & { functionReviewer: jest.Mock; providerReviewer: jest.Mock } {
  return {
    functionReviewer: jest.fn(() => async () => ({ decision: 'allow' })),
    providerReviewer: jest.fn(() => async () => ({ decision: 'allow' })),
  } as unknown as EnclaveReviewerFactories & { functionReviewer: jest.Mock; providerReviewer: jest.Mock };
}

const PROVIDER = { provider: 'openai', apiKey: 'sk-secret', model: 'gpt-test' };
const TOOLS = [{ name: 'users.list', description: 'Lists users' }];
/** What each reviewer gets beside the policy and the tools. */
const REVIEWER_LIMITS = { timeoutMs: 20_000, cache: { maxEntries: 1000, ttlMs: 300_000 } };

describe('codeCallReviewOptionsSchema', () => {
  it('turns every rule on, with read-then-send asking for changes, and approvals counting for an hour', () => {
    expect(reviewOptions()).toEqual({
      rules: { inputSchema: true, availability: true, destructive: true, readThenSend: 'needs_changes', fanOut: true },
      approvalMaxAgeSeconds: 3600,
      storage: { type: 'auto' },
      namespace: 'codecall-approvals',
    });
    expect(reviewOptions({ rules: false }).rules).toBe(false);
  });

  it('takes an https endpoint, or http on a loopback host only', () => {
    const withBaseUrl = (baseUrl: string) =>
      codeCallReviewOptionsSchema.safeParse({ provider: { ...PROVIDER, baseUrl }, policy: 'p' }).success;

    expect(withBaseUrl('https://models.example.com/v1')).toBe(true);
    expect(withBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(withBaseUrl('http://127.0.0.1:8080')).toBe(true);
    expect(withBaseUrl('http://[::1]:8080')).toBe(true);
    expect(withBaseUrl('http://models.example.com/v1')).toBe(false);
    expect(withBaseUrl('ftp://models.example.com')).toBe(false);
    expect(withBaseUrl('not a url')).toBe(false);
  });

  it('needs a policy with a provider, and a function as the reviewer', () => {
    expect(codeCallReviewOptionsSchema.safeParse({ provider: PROVIDER }).success).toBe(false);
    expect(codeCallReviewOptionsSchema.safeParse({ provider: PROVIDER, policy: 'Read only' }).success).toBe(true);
    expect(codeCallReviewOptionsSchema.safeParse({ reviewer: 'not a function' }).success).toBe(false);
  });
});

describe('CodeCallReviewService', () => {
  it('versions the policy by the provider endpoint, so a grant from one endpoint does not cover another', () => {
    const version = (baseUrl: string) =>
      new CodeCallReviewService(reviewOptions({ provider: { ...PROVIDER, baseUrl }, policy: 'a' })).policyVersion;

    expect(version('https://models-a.example.com/v1')).not.toBe(version('https://models-b.example.com/v1'));
  });

  it('versions the policy by what decides, never by the API key', () => {
    const version = (input: Record<string, unknown>) => new CodeCallReviewService(reviewOptions(input)).policyVersion;

    expect(version({ provider: PROVIDER, policy: 'a' })).toBe(
      version({ provider: { ...PROVIDER, apiKey: 'sk-other' }, policy: 'a' }),
    );
    expect(version({ provider: PROVIDER, policy: 'a' })).not.toBe(version({ provider: PROVIDER, policy: 'b' }));
    expect(version({})).not.toBe(version({ rules: { fanOut: false } }));
    expect(version({})).not.toBe(version({ policyVersion: '2' }));
    expect(version({})).toMatch(/^[0-9a-f]{64}$/);
  });

  it('has no reviewers without a provider or a function', async () => {
    const factories = fakeFactories();
    const service = new CodeCallReviewService(reviewOptions(), async () => factories);

    expect(service.hasReviewers).toBe(false);
    expect(await service.reviewersFor(TOOLS)).toEqual([]);
  });

  it("makes the function reviewer, then the provider's, once for each list of tools", async () => {
    const factories = fakeFactories();
    const load = jest.fn(async () => factories);
    const reviewer = async (): Promise<ReviewDecision> => ({ decision: 'allow' });
    const service = new CodeCallReviewService(
      reviewOptions({ provider: PROVIDER, reviewer, policy: 'Read only' }),
      load,
    );

    expect(service.hasReviewers).toBe(true);
    expect(await service.reviewersFor(TOOLS)).toHaveLength(2);
    await service.reviewersFor([...TOOLS]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(factories.functionReviewer).toHaveBeenCalledWith(reviewer, {
      policy: 'Read only',
      tools: TOOLS,
      ...REVIEWER_LIMITS,
    });
    expect(factories.providerReviewer).toHaveBeenCalledWith({
      ...PROVIDER,
      policy: 'Read only',
      tools: TOOLS,
      baseUrl: 'https://api.openai.com/v1',
      ...REVIEWER_LIMITS,
    });

    await service.reviewersFor([{ name: 'mail.send', description: 'Sends mail' }]);
    expect(load).toHaveBeenCalledTimes(2);

    // Callers who are offered different tools take turns
    await service.reviewersFor(TOOLS);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("loads Enclave's reviewers from the worker entry", async () => {
    const reviewer = jest.fn(async (): Promise<ReviewDecision> => ({ decision: 'denied', reason: 'no' }));
    const service = new CodeCallReviewService(reviewOptions({ reviewer, policy: 'p' }));
    const [functionReviewer] = await service.reviewersFor(TOOLS);

    const input: PreReviewInput = {
      phase: 'script',
      code: 'return 1;',
      analysis: { toolCalls: [], flows: [], bounds: [], complete: true },
    };
    expect(await functionReviewer?.(input)).toEqual({ decision: 'denied', reason: 'no' });
  });
});

describe('reviewResultOf and reviewDecisionOf', () => {
  const findings = [{ rule: 'r', message: 'm' }];
  const pending = { reference: { id: 'codecall:approval:x' } };

  it('gives each status its result', () => {
    expect(reviewResultOf({ status: 'review_failed', reason: 'down', phase: 'script' })).toEqual({
      status: 'review_failed',
      error: { message: 'Review failed: down. Nothing ran, so the same script can be sent again.' },
    });
    expect(
      reviewResultOf({ status: 'review_failed', reason: 'down', phase: 'call', toolName: 'users.close' }),
    ).toMatchObject({
      error: {
        message: expect.stringMatching(/^Review failed at the call to users\.close: down\. The calls before it ran/),
      },
    });
    expect(reviewResultOf({ status: 'review_failed', reason: 'down', phase: 'call' })).toEqual({
      status: 'review_failed',
      error: { message: 'Review failed: down. The calls before it ran, and their effects are not rolled back.' },
    });
    expect(reviewResultOf({ status: 'needs_changes', findings })).toEqual({ status: 'needs_changes', findings });
    expect(reviewResultOf({ status: 'needs_changes' })).toEqual({ status: 'needs_changes', findings: [] });
    expect(reviewResultOf({ status: 'needs_approval', reason: 'person', findings }, pending)).toEqual({
      status: 'needs_approval',
      reason: 'person',
      approval: { id: 'codecall:approval:x' },
      findings,
    });
    expect(reviewResultOf({ status: 'needs_approval' })).toEqual({ status: 'needs_approval', reason: '' });
    expect(reviewResultOf({ status: 'denied', reason: 'no' })).toEqual({ status: 'denied', reason: 'no' });
    expect(reviewResultOf({ status: 'denied', reason: 'no', findings })).toEqual({
      status: 'denied',
      reason: 'no',
      findings,
    });
  });

  it("records a review status as the decision, and any other run's as allow", () => {
    expect(reviewDecisionOf({ status: 'denied', reason: 'no' })).toBe('denied');
    expect(reviewDecisionOf({ status: 'ok', result: 1 })).toBe('allow');
  });
});

describe('reviewInvocation', () => {
  function runReviewWith(pre: RunReview['pre'], timeoutMs?: number): RunReview {
    const review = new RunReview({
      reviewers: async () => [],
      approvals: new ReviewApprovals({ scriptHash: 'h', policyVersion: 'v', maxAgeMs: 1, granted: new Set() }),
      hasApprovalChannel: true,
      timeoutMs,
    });
    Object.defineProperty(review, 'pre', { value: pre });
    return review;
  }

  it('fails the review, failing closed, when it takes longer than review.timeoutMs', async () => {
    const neverAnswers = () => new Promise<never>(() => undefined);

    expect(await reviewInvocation(runReviewWith(neverAnswers, 20), invocationScriptOf('users.list', {}), {})).toEqual({
      status: 'review_failed',
      error: {
        message:
          'Review failed: The review hook did not answer within 20 ms. Nothing ran, so the same script can be sent again.',
      },
    });
  });

  it('gives the review 30 seconds when review.timeoutMs is unset', () => {
    expect(runReviewWith(async () => ({ decision: 'allow' })).timeoutMs).toBe(30_000);
  });

  it('stands for a one-call script with canonical arguments', () => {
    expect(invocationScriptOf('users.list', { b: 1, a: 2 })).toBe(
      'return await callTool("users.list", {"a":2,"b":1});',
    );
    expect(invocationScriptOf('users.list', undefined)).toBe('return await callTool("users.list", {});');
  });

  it('lets an allowed call run, and refuses a refused one', async () => {
    const code = invocationScriptOf('users.list', {});

    expect(
      await reviewInvocation(
        runReviewWith(async () => ({ decision: 'allow' })),
        code,
        {},
      ),
    ).toBeUndefined();
    expect(
      await reviewInvocation(
        runReviewWith(async () => ({ decision: 'denied', reason: 'no' })),
        code,
        {},
      ),
    ).toEqual({ status: 'denied', reason: 'no' });
  });

  it("fails the review with a reviewer's own message, or a fixed one", async () => {
    const code = invocationScriptOf('users.list', {});
    const reviewerError = Object.assign(new Error('The model answer is not JSON'), { name: 'ReviewerError' });

    expect(
      await reviewInvocation(
        runReviewWith(async () => {
          throw reviewerError;
        }),
        code,
        {},
      ),
    ).toEqual({
      status: 'review_failed',
      error: {
        message: 'Review failed: The model answer is not JSON. Nothing ran, so the same script can be sent again.',
      },
    });
    expect(
      await reviewInvocation(
        runReviewWith(async () => {
          throw new Error('secret detail');
        }),
        code,
        {},
      ),
    ).toEqual({
      status: 'review_failed',
      error: { message: 'Review failed: The review hook threw. Nothing ran, so the same script can be sent again.' },
    });
  });
});

describe('approval elicitation', () => {
  function scopeWith(enabled: boolean, capabilities?: Record<string, unknown>) {
    return {
      metadata: { elicitation: { enabled } },
      notifications: { getClientCapabilities: jest.fn(() => capabilities) },
    } as unknown as Parameters<typeof clientCanElicit>[0];
  }
  const context = (extra: Record<string, unknown> = {}) =>
    ({ sessionId: 's-1', ...extra }) as unknown as Parameters<typeof clientCanElicit>[1];

  it('asks only when the server enables elicitation and the client declared it', () => {
    expect(clientCanElicit(scopeWith(false, { elicitation: {} }), context())).toBe(false);
    expect(clientCanElicit(scopeWith(true, { elicitation: {} }), undefined)).toBe(false);
    expect(clientCanElicit(scopeWith(true, {}), context())).toBe(false);
    expect(clientCanElicit(scopeWith(true, { elicitation: {} }), context())).toBe(true);
  });

  it('reads the declaration of the request under protocol 2026-07-28', () => {
    const exchange = (supported: boolean) => ({ getMrtrExchange: () => ({ supportsElicitation: () => supported }) });

    expect(clientCanElicit(scopeWith(true), context(exchange(true)))).toBe(true);
    expect(clientCanElicit(scopeWith(true), context(exchange(false)))).toBe(false);
  });

  describe('approvalQuestionOf', () => {
    const reference = { id: 'codecall:approval:x' };
    const closeTool = {
      name: 'users.close',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, wipe: { type: 'boolean' } } },
    };
    const callOf = (args: unknown) => ({ reference, call: { toolName: 'users.close', args } });
    const asked = (args: unknown) => approvalQuestionOf('Destructive', callOf(args), { tool: closeTool, script: '' });

    it('shows the tool and every argument, keys sorted, and that an approval lets the call run once', () => {
      expect(asked({ wipe: true, id: 'u1' })).toBe(
        'Destructive\n\nTool: users.close\nArguments: {"id":"u1","wipe":true}\n\n' +
          'Allow this call? Approving it lets it run once.',
      );
      expect(asked(undefined)).toContain('Arguments: null');
    });

    it('shows long arguments whole, and asks nothing when they are longer than it shows', () => {
      const shown = asked({ note: 'n'.repeat(1000), id: 'u1', wipe: true });
      expect(shown).toContain(`"note":"${'n'.repeat(1000)}"`);
      expect(shown).toContain('"wipe":true');

      expect(asked({ note: 'n'.repeat(MAX_SHOWN_CHARS), id: 'u1' })).toBeUndefined();
    });

    it('names the arguments the tool does not declare', () => {
      expect(asked({ id: 'u1', _: 'x', extra: 1 })).toContain('Not arguments of this tool: "_", "extra"');
      expect(asked({ id: 'u1' })).not.toContain('Not arguments of this tool');
    });

    it('names every argument of a call to a tool that declares no inputs, and none for a schema without properties', () => {
      const askedOf = (inputSchema: Readonly<Record<string, unknown>> | null) =>
        approvalQuestionOf('Destructive', callOf({ id: 'u1' }), {
          tool: { name: 'users.close', inputSchema },
          script: '',
        });

      expect(askedOf(null)).toContain('Not arguments of this tool: "id"');
      expect(askedOf({ type: 'object' })).not.toContain('Not arguments of this tool');
    });

    it('shows control, bidirectional and invisible characters as escapes', () => {
      const shown = approvalQuestionOf('Re\nason', callOf({ id: 'u1\u202e\u200b\u0085' }), {
        tool: closeTool,
        script: '',
      });

      expect(shown).toContain('Re\\nason');
      expect(shown).toContain('"id":"u1\\u202e\\u200b\\u0085"');
      expect(shown).not.toMatch(/[\u202e\u200b\u0085]/u);
    });

    it('asks nothing about a call whose tool is not a tool of the server', () => {
      expect(approvalQuestionOf('Destructive', callOf({ id: 'u1' }), { script: '' })).toBeUndefined();
    });

    it('names the tools a script calls by another name than their own', () => {
      const pending = { reference, otherNames: { report: 'monthly_report' } };

      expect(approvalQuestionOf('Needs a person', pending, { script: "return callTool('report', {});" })).toContain(
        'return callTool(\'report\', {});\n\nTools under another name: "report" is monthly_report\n\nAllow this script',
      );
    });

    it('shows the whole script for an approval of the script, and asks nothing about one longer than it shows', () => {
      const script = "const a = 1;\n\treturn callTool('users.close', { id: 'u1' });";

      expect(approvalQuestionOf('Needs a person', { reference }, { script })).toBe(
        `Needs a person\n\nScript:\n${script}\n\nAllow this script to run? Approving it lets it run once.`,
      );
      expect(approvalQuestionOf('Needs a person', { reference }, { script: 'x'.repeat(MAX_SHOWN_CHARS + 1) })).toBe(
        undefined,
      );
    });
  });
});

describe('createRunReview', () => {
  const closeTool = {
    name: 'users.close',
    fullName: 'crm:users.close',
    metadata: { description: 'Closes an account', annotations: { destructiveHint: true } },
    getInputJsonSchema: () => ({ type: 'object', properties: { id: { type: 'string' } } }),
  };
  const runFlowForOutput = async (_flow: string, input: unknown) => input;
  const scope = { tools: { getTools: () => [closeTool] }, runFlowForOutput } as unknown as RunReviewCaller['scope'];
  const closeInput: PreReviewInput = {
    phase: 'call',
    toolName: 'users.close',
    args: { id: 'u1' },
    callIndex: 0,
    analysis: { toolCalls: [], flows: [], bounds: [], complete: true },
  };

  function callerWith(overrides: Partial<RunReviewCaller> = {}): RunReviewCaller {
    const config = new CodeCallConfig({});
    return {
      scope,
      config,
      authInfo: {},
      judge: (name) => checkCodeCallToolAccess<ToolEntry>(scope, config, name),
      canElicit: false,
      granted: new Set(),
      ...overrides,
    };
  }

  it("reads a context-specific grant in the caller's approval context", async () => {
    const service = new CodeCallReviewService(reviewOptions());
    const context = { type: 'repo', identifier: 'crm' };
    const approvalService: ApprovalServiceView = {
      queryApprovals: async () => [{ state: 'approved', scope: 'context_specific', grantedAt: Date.now(), context }],
    };

    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const approvalLedger = new CodeCallApprovalLedger(createRootStorage(adapter).namespace('codecall-approvals'));

    const inContext = await createRunReview(
      service,
      callerWith({ approvalService, approvalLedger, authInfo: { extra: { approvalContext: context } } }),
      'h',
    );
    const elsewhere = await createRunReview(service, callerWith({ approvalService, approvalLedger }), 'h');

    expect(await inContext.pre(closeInput)).toEqual({ decision: 'allow' });
    expect((await elsewhere.pre(closeInput)).decision).toBe('needs_approval');
  });

  it('counts as effects the tools that are not read-only and reached their tool, from the journal', async () => {
    const service = new CodeCallReviewService(reviewOptions());
    const journal = new RunJournal();
    journal.begin('users.close', { id: 'u0' }).succeed({});
    journal.begin('users.close', { id: 'u9' }).fail({ code: 'ACCESS_DENIED' });
    const review = await createRunReview(service, callerWith({ canElicit: true, journal }), 'h');

    expect(await review.pre(closeInput)).toMatchObject({
      decision: 'needs_changes',
      findings: [{ rule: 'approval-after-effects', message: expect.stringContaining('but users.close already ran') }],
    });

    const refusedOnly = new RunJournal();
    refusedOnly.begin('users.close', { id: 'u9' }).fail({ code: 'ACCESS_DENIED' });
    const clean = await createRunReview(service, callerWith({ canElicit: true, journal: refusedOnly }), 'h');
    expect((await clean.pre(closeInput)).decision).toBe('needs_approval');
  });

  it('denies a destructive call without the Approval plugin or elicitation, and asks with elicitation', async () => {
    const service = new CodeCallReviewService(reviewOptions());

    expect((await (await createRunReview(service, callerWith(), 'h')).pre(closeInput)).decision).toBe('denied');
    expect(
      (await (await createRunReview(service, callerWith({ canElicit: true }), 'h')).pre(closeInput)).decision,
    ).toBe('needs_approval');
  });

  it("gives the server's reviewers the tools CodeCall may call, and runs no rule with rules off", async () => {
    const reviewer = jest.fn(async (): Promise<ReviewDecision> => ({ decision: 'allow' }));
    const factories = fakeFactories();
    const service = new CodeCallReviewService(reviewOptions({ rules: false, reviewer }), async () => factories);
    const review = await createRunReview(service, callerWith(), 'h');

    expect(await review.pre(closeInput)).toEqual({ decision: 'allow' });
    await review.pre({ phase: 'script', code: 'return 1;', analysis: closeInput.analysis });
    expect(factories.functionReviewer).toHaveBeenCalledWith(reviewer, {
      policy: '',
      tools: [{ name: 'users.close', description: 'Closes an account' }],
      ...REVIEWER_LIMITS,
    });
  });

  it('names each tool to the reviewers as a script calls it, by its full name where two tools share a name', async () => {
    const factories = fakeFactories();
    const reviewer = async (): Promise<ReviewDecision> => ({ decision: 'allow' });
    const service = new CodeCallReviewService(reviewOptions({ rules: false, reviewer }), async () => factories);
    const summaryOf = (app: string) => ({
      name: 'summary',
      fullName: `${app}.summary`,
      metadata: { description: `Summary of ${app}` },
    });
    const entries = [summaryOf('billing'), summaryOf('support')];
    const tools = { getTools: () => entries };
    const caller = callerWith({ scope: { tools, runFlowForOutput } as unknown as RunReviewCaller['scope'] });

    const review = await createRunReview(service, caller, 'h');
    await review.pre({ phase: 'script', code: 'return 1;', analysis: closeInput.analysis });

    expect(factories.functionReviewer).toHaveBeenCalledWith(reviewer, {
      policy: '',
      tools: [
        { name: 'summary', description: 'Summary of billing' },
        { name: 'support.summary', description: 'Summary of support' },
      ],
      ...REVIEWER_LIMITS,
    });
  });

  it("names the subject's issuer and tenant, since two issuers can give one subject", () => {
    const contextFor = (iss: string, tenant?: string) => {
      const user = { sub: 'u-1', iss };
      const authInfo = { user, clientId: 'u-1', extra: { ...(tenant && { tenant }) } };
      return reviewContextOf({ tryGetContext: () => ({ authInfo }), auth: { isAnonymous: false, user } }, 'mcp');
    };

    expect(contextFor('https://a.example')).toMatchObject({
      subject: 'u-1',
      issuer: 'https://a.example',
      tenant: null,
    });
    expect(contextFor('https://b.example', 'north')).toMatchObject({ issuer: 'https://b.example', tenant: 'north' });
  });

  it('passes the hooks the session, the signed-in subject and the surface', () => {
    const verified = { tryGetContext: () => ({ verifiedSessionId: 's-1' }) };

    expect(reviewContextOf({ ...verified, auth: { isAnonymous: false, user: { sub: 'u-1' } } }, 'mcp')).toEqual({
      session: 's-1',
      subject: 'u-1',
      issuer: null,
      tenant: null,
      surface: 'mcp',
    });
    expect(
      reviewContextOf({ tryGetContext: () => undefined, auth: { isAnonymous: true, user: {} } }, undefined),
    ).toEqual({ session: null, subject: null, issuer: null, tenant: null, surface: null });
    expect(reviewContextOf({ ...verified, auth: { isAnonymous: false, user: {} } }, undefined).subject).toBeNull();
  });
});
