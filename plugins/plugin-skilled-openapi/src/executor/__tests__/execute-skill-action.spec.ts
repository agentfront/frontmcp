// Unit coverage for the shared skill-action executor that powers run_workflow's
// `callTool(actionId, input)` bridge: authorize → validate input → execute →
// validate output → envelope, plus opt-in audit. The outbound call
// (`executeOperation`) is mocked so these tests stay hermetic.
import { scopeHidingSkills } from '../../__tests__/skill-filter-scope.fixture';
import type { HiddenOpEntry, OperationListings } from '../../registry/hidden-op.registry';
import { AuthorityGuard, type UnprotectedOpsPolicy } from '../../security/authority-guard';
import { visibleListingsWhenCalled, type SkillFilterScope } from '../../security/skill-visibility';
import { unknownActionError } from '../action-outcome';
import { authorizeAction, executeSkillAction, type SkillActionDeps } from '../execute-skill-action';

const mockExecuteOperation = jest.fn();
jest.mock('../openapi-runtime', () => ({
  executeOperation: (args: unknown) => mockExecuteOperation(args),
}));

function makeEntry(overrides: Partial<HiddenOpEntry['op']> = {}): HiddenOpEntry {
  return {
    skillId: 'content',
    bundleId: 'b1',
    bundleVersion: 'v1',
    service: { id: 'svc', baseUrl: 'https://api.example.com', description: '' } as HiddenOpEntry['service'],
    authBinding: { kind: 'none' } as HiddenOpEntry['authBinding'],
    op: {
      operationId: 'getThing',
      serviceId: 'svc',
      httpMethod: 'GET',
      pathTemplate: '/things/{id}',
      summary: 'Get a thing',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'number' } },
        required: ['id'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { id: { type: 'number' }, name: { type: 'string' } } },
      mapper: [{ inputKey: 'id', type: 'path', key: 'id', required: true }],
      requiredAuthorities: undefined,
      ...overrides,
    } as HiddenOpEntry['op'],
  };
}

function makeDeps(
  over: {
    granted?: boolean;
    deniedBy?: string;
    audit?: SkillActionDeps['audit'];
    confirm?: SkillActionDeps['config']['confirm'];
    confirmAction?: SkillActionDeps['confirmAction'];
    visibleListings?: SkillActionDeps['visibleListings'];
  } = {},
): SkillActionDeps & { bundleStore: unknown } {
  return {
    config: {
      outbound: {
        allowHttp: false,
        allowPrivateNetworks: true,
        defaultTimeoutMs: 5000,
        defaultMaxResponseBytes: 262144,
        maxConcurrencyPerHost: 10,
      },
      ...(over.confirm ? { confirm: over.confirm } : {}),
    } as SkillActionDeps['config'],
    confirmAction: over.confirmAction ?? jest.fn(async () => ({ confirmation: 'confirmed' as const })),
    resolver: { resolve: jest.fn(async () => undefined) as never },
    guard: { check: jest.fn(async () => ({ granted: over.granted ?? true, deniedBy: over.deniedBy })) } as never,
    visibleListings: over.visibleListings ?? scopeHidingSkills().visibleListings,
    bundleStore: { current: () => undefined } as never,
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), child: () => ({ warn: jest.fn() }) } as never,
    ...(over.audit ? { audit: over.audit } : {}),
  };
}

describe('executeSkillAction', () => {
  beforeEach(() => {
    mockExecuteOperation.mockReset();
  });

  it('returns the data envelope on a successful, schema-valid call', async () => {
    mockExecuteOperation.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 1, name: 'thing' },
      contentType: 'application/json',
    });
    const res = await executeSkillAction({ listings: [makeEntry()], input: { id: 1 }, authInfo: {}, deps: makeDeps() });
    expect(res).toEqual({ ok: true, status: 200, data: { id: 1, name: 'thing' }, contentType: 'application/json' });
    expect(mockExecuteOperation).toHaveBeenCalledTimes(1);
  });

  it('denies when the authority guard rejects (executeOperation never runs)', async () => {
    const res = await executeSkillAction({
      listings: [makeEntry({ requiredAuthorities: { allOf: ['admin'] } as never })],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ granted: false, deniedBy: 'missing admin' }),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/authority denied: missing admin/);
    expect(mockExecuteOperation).not.toHaveBeenCalled();
  });

  it('rejects input that fails the op input schema (no outbound call)', async () => {
    const res = await executeSkillAction({
      listings: [makeEntry()],
      input: { id: 'not-a-number' },
      authInfo: {},
      deps: makeDeps(),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/input validation failed/);
    expect(mockExecuteOperation).not.toHaveBeenCalled();
  });

  it('rejects when the upstream JSON response fails the output schema', async () => {
    mockExecuteOperation.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 'wrong-type' },
      contentType: 'application/json',
    });
    const res = await executeSkillAction({ listings: [makeEntry()], input: { id: 1 }, authInfo: {}, deps: makeDeps() });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/output schema/);
  });

  it('reports a bodyless JSON answer (a 204) as a success, without checking it against the output schema', async () => {
    mockExecuteOperation.mockResolvedValue({ ok: true, status: 204, data: null, contentType: 'application/json' });

    const res = await executeSkillAction({ listings: [makeEntry()], input: { id: 1 }, authInfo: {}, deps: makeDeps() });

    expect(res).toEqual({ ok: true, status: 204, contentType: 'application/json' });
  });

  it('passes an upstream ok:false envelope through unchanged (no output validation)', async () => {
    mockExecuteOperation.mockResolvedValue({ ok: false, status: 404, error: 'not found' });
    const res = await executeSkillAction({ listings: [makeEntry()], input: { id: 1 }, authInfo: {}, deps: makeDeps() });
    expect(res).toMatchObject({ ok: false, status: 404, error: 'not found' });
  });

  it('writes audit records (authority-pass + http-call-success) when an audit writer is configured', async () => {
    mockExecuteOperation.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 1, name: 'x' },
      contentType: 'application/json',
    });
    const writer = {
      writeAuthorityPass: jest.fn(async (_record: unknown) => undefined),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    const res = await executeSkillAction({
      listings: [makeEntry()],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ audit: { writer: writer as never, subject: 'user-1' } }),
    });
    expect(res.ok).toBe(true);
    // Detached writes — allow microtasks to flush.
    await new Promise((r) => setTimeout(r, 0));
    expect(writer.writeAuthorityPass).toHaveBeenCalledTimes(1);
    expect(writer.writeHttpCallSuccess).toHaveBeenCalledTimes(1);
    expect(writer.writeAuthorityPass.mock.calls[0][0]).toMatchObject({
      subject: 'user-1',
      actionId: 'getThing',
      skillId: 'content',
    });
  });

  it('audits authority-fail on denial', async () => {
    const writer = {
      writeAuthorityPass: jest.fn(async () => undefined),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    await executeSkillAction({
      listings: [makeEntry({ requiredAuthorities: { allOf: ['admin'] } as never })],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ granted: false, deniedBy: 'nope', audit: { writer: writer as never, subject: 'u' } }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(writer.writeAuthorityFail).toHaveBeenCalledTimes(1);
    expect(writer.writeHttpCallSuccess).not.toHaveBeenCalled();
  });

  describe('when the call failed for a reason of the server', () => {
    const { NODE_ENV } = process.env;
    const reason = 'request to the service failed: no route to the billing service';

    afterEach(() => {
      process.env['NODE_ENV'] = NODE_ENV;
    });

    async function failedCall(nodeEnv: string) {
      process.env['NODE_ENV'] = nodeEnv;
      mockExecuteOperation.mockResolvedValue({
        ok: false,
        status: 0,
        data: null,
        error: reason,
        publicError: 'request to the service failed',
      });
      const writeHttpCallFailure = jest.fn(async (_record: unknown, _failure: unknown) => undefined);
      const writer = { writeAuthorityPass: jest.fn(async () => undefined), writeHttpCallFailure };
      const deps = makeDeps({ audit: { writer: writer as never, subject: 'u' } });
      const result = await executeSkillAction({ listings: [makeEntry()], input: { id: 1 }, authInfo: {}, deps });
      return { result, warned: (deps.logger.warn as jest.Mock).mock.calls, audited: writeHttpCallFailure.mock.calls };
    }

    it('names what failed and an error ID in production, and gives the reason to the log and the audit', async () => {
      const { result, warned, audited } = await failedCall('production');

      const [, errorId] =
        /^request to the service failed \(error ID: (err_[0-9a-f]+)\)$/.exec(result.error ?? '') ?? [];
      expect(result).toEqual({ ok: false, status: 0, error: expect.stringContaining('(error ID: err_') });
      expect(warned).toEqual([[expect.stringContaining(`"getThing" failed (error ID: ${errorId}): ${reason}`)]]);
      expect(audited[0][1]).toEqual({ status: 0, error: reason });
    });

    it('answers with the reason in development', async () => {
      const { result } = await failedCall('test');

      expect(result).toEqual({ ok: false, status: 0, error: reason });
    });
  });

  it('rethrows when the outbound call throws, after a detached http-call-failure audit', async () => {
    const boom = new Error('network down');
    mockExecuteOperation.mockRejectedValue(boom);
    const writer = {
      writeAuthorityPass: jest.fn(async () => undefined),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    await expect(
      executeSkillAction({
        listings: [makeEntry()],
        input: { id: 1 },
        authInfo: {},
        deps: makeDeps({ audit: { writer: writer as never, subject: 'u' } }),
      }),
    ).rejects.toThrow('network down');
    await new Promise((r) => setTimeout(r, 0));
    expect(writer.writeHttpCallFailure).toHaveBeenCalledWith(expect.anything(), { status: 0, error: boom });
  });

  it('tolerates a malformed pinned service URL (allowedHosts stays empty)', async () => {
    mockExecuteOperation.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 1, name: 'x' },
      contentType: 'application/json',
    });
    const entry = makeEntry();
    entry.service = { ...entry.service, baseUrl: 'http://[not a url' } as HiddenOpEntry['service'];
    const res = await executeSkillAction({ listings: [entry], input: { id: 1 }, authInfo: {}, deps: makeDeps() });
    expect(res.ok).toBe(true);
    const passed = mockExecuteOperation.mock.calls[0][0] as { deps: { allowedHosts: Set<string> } };
    expect(passed.deps.allowedHosts.size).toBe(0);
  });

  it('audits an upstream ok:false with a synthesized message when the envelope has no error', async () => {
    mockExecuteOperation.mockResolvedValue({ ok: false, status: 503 });
    const writer = {
      writeAuthorityPass: jest.fn(async () => undefined),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    const res = await executeSkillAction({
      listings: [makeEntry()],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ audit: { writer: writer as never, subject: 'u' } }),
    });
    expect(res).toMatchObject({ ok: false, status: 503 });
    expect(res.error).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(writer.writeHttpCallFailure).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 503, error: 'http call failed with status 503' }),
    );
  });

  it('sends the request under the signal of the workflow that made the call', async () => {
    mockExecuteOperation.mockResolvedValue({ ok: true, status: 200, data: { id: 1 }, contentType: 'application/json' });
    const workflowEnded = new AbortController();

    await executeSkillAction({
      listings: [makeEntry()],
      input: { id: 1 },
      authInfo: {},
      signal: workflowEnded.signal,
      deps: makeDeps(),
    });

    expect(mockExecuteOperation).toHaveBeenCalledWith(expect.objectContaining({ signal: workflowEnded.signal }));
  });

  it('logs a warning (never throws) when a detached audit write rejects', async () => {
    mockExecuteOperation.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 1, name: 'x' },
      contentType: 'application/json',
    });
    const warn = jest.fn();
    const writer = {
      writeAuthorityPass: jest.fn(async () => {
        throw new Error('audit backend down');
      }),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    const deps = makeDeps({ audit: { writer: writer as never, subject: 'u' } });
    (deps.logger as unknown as { warn: jest.Mock }).warn = warn;
    const res = await executeSkillAction({ listings: [makeEntry()], input: { id: 1 }, authInfo: {}, deps });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('authority-pass write failed'));
  });
});

describe('executeSkillAction: the guard judges the values the request is sent with', () => {
  const projectEntry = () =>
    makeEntry({
      operationId: 'getProject',
      pathTemplate: '/projects/{project}',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: ['string', 'null'], default: 'restricted' },
          page: { type: 'number', default: 2 },
        },
        additionalProperties: false,
      },
      mapper: [
        { inputKey: 'project', type: 'path', key: 'project', required: true },
        { inputKey: 'page', type: 'query', key: 'page', required: false },
      ],
    } as never);

  /** A guard that grants every project but "restricted". */
  const projectGuard = () => ({
    check: jest.fn(async ({ input }: { input: Record<string, unknown> }) =>
      input['project'] === 'restricted' ? { granted: false, deniedBy: 'restricted project' } : { granted: true },
    ),
  });

  beforeEach(() => {
    mockExecuteOperation.mockReset();
    mockExecuteOperation.mockResolvedValue({ ok: true, status: 200, data: {}, contentType: 'application/json' });
  });

  it.each([
    ['given as null', { project: null }],
    ['left out', {}],
  ])('denies a project %s that the request would send as its restricted default', async (_case, input) => {
    const deps = { ...makeDeps(), guard: projectGuard() as never };

    const res = await executeSkillAction({ listings: [projectEntry()], input, authInfo: {}, deps });

    expect(res).toMatchObject({ ok: false, error: 'authority denied: restricted project' });
    expect(mockExecuteOperation).not.toHaveBeenCalled();
  });

  it('sends exactly the values the guard granted', async () => {
    const guard = projectGuard();

    const res = await executeSkillAction({
      listings: [projectEntry()],
      input: { project: 'open' },
      authInfo: {},
      deps: { ...makeDeps(), guard: guard as never },
    });

    expect(res.ok).toBe(true);
    expect(guard.check).toHaveBeenCalledWith(expect.objectContaining({ input: { project: 'open', page: 2 } }));
    expect(mockExecuteOperation).toHaveBeenCalledWith(expect.objectContaining({ input: { project: 'open', page: 2 } }));
  });
});

describe('executeSkillAction: the defaults of the input schema', () => {
  beforeEach(() => {
    mockExecuteOperation.mockReset().mockResolvedValue({ ok: true, status: 200, data: {} });
  });

  const withDefault = (value: unknown, properties: Record<string, unknown> = {}) => ({
    type: 'object',
    properties,
    default: value,
  });

  async function call(properties: Record<string, unknown>, input: Record<string, unknown>) {
    const mapper = Object.keys(properties).map((key) => ({ inputKey: key, type: 'body' as const, key }));
    const entry = makeEntry({ inputSchema: { type: 'object', properties }, mapper });
    return executeSkillAction({ listings: [entry], input, authInfo: {}, deps: makeDeps() });
  }

  const sentInput = () => mockExecuteOperation.mock.calls[0][0].input;

  it('fill an object that is itself a default, however deep', async () => {
    const currency = { type: 'string', default: 'USD' };
    const total = withDefault({}, { currency });
    const properties = { limit: { type: 'integer', default: 20 }, filter: withDefault({ open: true }, { total }) };

    await call(properties, { id: 1 });

    expect(sentInput()).toEqual({ id: 1, limit: 20, filter: { open: true, total: { currency: 'USD' } } });
  });

  it('leave a value the caller gave', async () => {
    await call({ filter: withDefault({}, { page: { type: 'integer', default: 1 } }) }, { filter: { page: 3 } });

    expect(sentInput()).toEqual({ filter: { page: 3 } });
  });

  it('are sent when their enum lists them and the type beside it names another', async () => {
    await call({ version: { type: 'string', enum: [1, 2], default: 2 } }, {});

    expect(sentInput()).toEqual({ version: 2 });
  });

  it('are checked as a value of the caller is', async () => {
    const result = await call({ limit: { type: 'integer', default: 'many' } }, {});

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^input validation failed: limit: /) });
  });

  it('refuse the call when each brings another without end', async () => {
    const node: Record<string, unknown> = { type: 'object', default: {} };
    const properties = { node: { $ref: '#/$defs/node' } };
    node['properties'] = properties;
    const entry = makeEntry({ inputSchema: { type: 'object', properties, $defs: { node } }, mapper: [] });

    const result = await executeSkillAction({ listings: [entry], input: {}, authInfo: {}, deps: makeDeps() });

    expect(result).toEqual({
      ok: false,
      status: 0,
      error: 'input validation failed: the defaults of its schema bring further defaults without end',
    });
    expect(mockExecuteOperation).not.toHaveBeenCalled();
  });
});

describe('executeSkillAction: an action the confirm option names', () => {
  const DELETES = { methods: ['DELETE' as const], whenUnsupported: 'refuse' as const };
  const deleteThing = () => makeEntry({ operationId: 'deleteThing', httpMethod: 'DELETE' });

  beforeEach(() => {
    mockExecuteOperation.mockReset();
    mockExecuteOperation.mockResolvedValue({ ok: true, status: 204 });
  });

  it('asks with the listing and the validated input after authorization, and sends the request once confirmed', async () => {
    const confirmAction = jest.fn(async () => ({ confirmation: 'confirmed' as const }));
    const entry = deleteThing();

    const res = await executeSkillAction({
      listings: [entry],
      input: { id: 7 },
      authInfo: {},
      deps: makeDeps({ confirm: DELETES, confirmAction }),
    });

    expect(res).toEqual({ ok: true, status: 204 });
    expect(confirmAction).toHaveBeenCalledWith({ entry, input: { id: 7 } });
    expect(mockExecuteOperation).toHaveBeenCalledTimes(1);
  });

  it('fails a refused call with the reason, sending nothing, and audits it as a failed call', async () => {
    const writer = {
      writeAuthorityPass: jest.fn(async () => undefined),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    const deps = makeDeps({
      confirm: DELETES,
      confirmAction: jest.fn(async () => ({
        confirmation: 'declined' as const,
        refusal: 'the user declined: deleteThing',
      })),
      audit: { writer: writer as never, subject: 'u' },
    });

    const res = await executeSkillAction({ listings: [deleteThing()], input: { id: 7 }, authInfo: {}, deps });

    expect(res).toEqual({ ok: false, status: 0, error: 'the user declined: deleteThing' });
    expect(mockExecuteOperation).not.toHaveBeenCalled();
    expect(writer.writeAuthorityPass).toHaveBeenCalledTimes(1);
    expect(writer.writeHttpCallFailure).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'deleteThing', confirmation: 'declined' }),
      { status: 0, error: 'the user declined: deleteThing' },
    );
    expect(writer.writeHttpCallSuccess).not.toHaveBeenCalled();
  });

  it.each([
    ['the caller is denied', { granted: false, deniedBy: 'role:admin' }, { id: 7 }],
    ['the input is invalid', {}, { id: 'seven' }],
  ])('does not ask when %s', async (_case, guard, input) => {
    const confirmAction = jest.fn(async () => ({ confirmation: 'confirmed' as const }));

    const res = await executeSkillAction({
      listings: [deleteThing()],
      input,
      authInfo: {},
      deps: makeDeps({ ...guard, confirm: DELETES, confirmAction }),
    });

    expect(res.ok).toBe(false);
    expect(confirmAction).not.toHaveBeenCalled();
    expect(mockExecuteOperation).not.toHaveBeenCalled();
  });

  it('does not ask for an action no rule names, nor when there is no confirm option', async () => {
    const confirmAction = jest.fn(async () => ({ confirmation: 'confirmed' as const }));

    await executeSkillAction({
      listings: [makeEntry()],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ confirm: DELETES, confirmAction }),
    });
    await executeSkillAction({
      listings: [deleteThing()],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ confirmAction }),
    });

    expect(confirmAction).not.toHaveBeenCalled();
    expect(mockExecuteOperation).toHaveBeenCalledTimes(2);
  });
});

describe('executeSkillAction: whether the audit records say the call was confirmed', () => {
  const DELETES = { methods: ['DELETE' as const], whenUnsupported: 'refuse' as const };
  const deleteThing = () => makeEntry({ operationId: 'deleteThing', httpMethod: 'DELETE' });

  function recordingWriter() {
    const records: Array<{ phase: string; confirmation?: string }> = [];
    const record =
      (phase: string) =>
      async (ctx: { confirmation?: string }): Promise<void> => {
        records.push({ phase, ...(ctx.confirmation ? { confirmation: ctx.confirmation } : {}) });
      };
    const writer = {
      writeAuthorityPass: jest.fn(record('authority-check-pass')),
      writeAuthorityFail: jest.fn(record('authority-check-fail')),
      writeHttpCallSuccess: jest.fn(record('http-call-success')),
      writeHttpCallFailure: jest.fn(record('http-call-failure')),
    };
    return { audit: { writer: writer as never, subject: 'u' }, records };
  }

  beforeEach(() => {
    mockExecuteOperation.mockReset();
    mockExecuteOperation.mockResolvedValue({ ok: true, status: 204 });
  });

  it('records not_required for an action no rule names, from the records written after the input check', async () => {
    const { audit, records } = recordingWriter();

    await executeSkillAction({
      listings: [makeEntry()],
      input: { id: 1 },
      authInfo: {},
      deps: makeDeps({ confirm: DELETES, audit }),
    });

    expect(records).toEqual([
      { phase: 'authority-check-pass' },
      { phase: 'http-call-success', confirmation: 'not_required' },
    ]);
  });

  it.each([['confirmed' as const], ['skipped' as const]])(
    "records the decision, %s, of a call that ran, on its outcome's record",
    async (confirmation) => {
      const { audit, records } = recordingWriter();

      await executeSkillAction({
        listings: [deleteThing()],
        input: { id: 7 },
        authInfo: {},
        deps: makeDeps({ confirm: DELETES, confirmAction: async () => ({ confirmation }), audit }),
      });

      expect(records).toEqual([{ phase: 'authority-check-pass' }, { phase: 'http-call-success', confirmation }]);
    },
  );

  it('records the decision of a call that ran and then failed', async () => {
    mockExecuteOperation.mockResolvedValue({ ok: false, status: 500, error: 'boom' });
    const { audit, records } = recordingWriter();

    await executeSkillAction({
      listings: [deleteThing()],
      input: { id: 7 },
      authInfo: {},
      deps: makeDeps({ confirm: DELETES, audit }),
    });

    expect(records).toEqual([
      { phase: 'authority-check-pass' },
      { phase: 'http-call-failure', confirmation: 'confirmed' },
    ]);
  });

  it('records unanswered for a call refused because no answer came', async () => {
    const { audit, records } = recordingWriter();
    const refusal = 'the user did not answer in time: deleteThing';

    const res = await executeSkillAction({
      listings: [deleteThing()],
      input: { id: 7 },
      authInfo: {},
      deps: makeDeps({ confirm: DELETES, confirmAction: async () => ({ confirmation: 'unanswered', refusal }), audit }),
    });

    expect(res).toEqual({ ok: false, status: 0, error: refusal });
    expect(records).toEqual([
      { phase: 'authority-check-pass' },
      { phase: 'http-call-failure', confirmation: 'unanswered' },
    ]);
  });

  it('records no confirmation on a call that ends before it is decided', async () => {
    const { audit, records } = recordingWriter();

    await executeSkillAction({
      listings: [deleteThing()],
      input: { id: 'seven' },
      authInfo: {},
      deps: makeDeps({ confirm: DELETES, audit }),
    });
    await executeSkillAction({
      listings: [deleteThing()],
      input: { id: 7 },
      authInfo: {},
      deps: makeDeps({ granted: false, deniedBy: 'role:admin', confirm: DELETES, audit }),
    });

    expect(records).toEqual([
      { phase: 'authority-check-pass' },
      { phase: 'http-call-failure' },
      { phase: 'authority-check-fail' },
    ]);
  });
});

describe('authorizeAction: an operation several skills list', () => {
  const ADMIN = { roles: { any: ['admin'] } };
  const VIEWER = { user: { iss: 'test', sub: 'viewer', roles: ['viewer'] } };

  const listing = (
    skillId: string,
    skillRequiredAuthorities?: HiddenOpEntry['skillRequiredAuthorities'],
    op: Partial<HiddenOpEntry['op']> = {},
  ): HiddenOpEntry => ({
    ...makeEntry(op),
    skillId,
    ...(skillRequiredAuthorities ? { skillRequiredAuthorities } : {}),
  });

  const authorize = (
    listings: OperationListings,
    unprotectedOps: UnprotectedOpsPolicy = 'allow',
    visibleListings = scopeHidingSkills().visibleListings,
  ) =>
    authorizeAction({
      listings,
      visibleListings,
      guard: new AuthorityGuard(),
      unprotectedOps,
      authInfo: VIEWER,
      input: { id: 1 },
    });

  it.each([
    ['the admin skill first', [listing('billing-admin', ADMIN), listing('invoices')]],
    ['the public skill first', [listing('invoices'), listing('billing-admin', ADMIN)]],
  ] as const)('runs under the skill that admits the caller, with %s', async (_order, listings) => {
    const { entry, result } = await authorize(listings);

    expect(result.granted).toBe(true);
    expect(entry.skillId).toBe('invoices');
  });

  it("returns the first listing's denial when no listing admits the caller", async () => {
    const { entry, result } = await authorize([
      listing('billing-admin', ADMIN),
      listing('finance', { roles: { any: ['finance'] } }),
    ]);

    expect(result.granted).toBe(false);
    expect(result.deniedBy).toEqual(expect.any(String));
    expect(entry.skillId).toBe('billing-admin');
  });

  it("applies the operation's own rule under every listing", async () => {
    const { result } = await authorize([listing('invoices', undefined, { requiredAuthorities: ADMIN })]);

    expect(result.granted).toBe(false);
  });

  it('keeps unprotectedOps "deny" and public: true as they are for one listing', async () => {
    const denied = await authorize([listing('invoices'), listing('billing-admin', ADMIN)], 'deny');
    const allowed = await authorize(
      [listing('invoices', undefined, { public: true }), listing('billing-admin', ADMIN, { public: true })],
      'deny',
    );

    expect(denied.result).toMatchObject({ granted: false, deniedBy: 'unprotected_operation_denied' });
    expect(allowed.result.granted).toBe(true);
    expect(allowed.entry.skillId).toBe('invoices');
  });

  it('audits the call under the skill that admitted the caller', async () => {
    mockExecuteOperation.mockResolvedValue({ ok: true, status: 200, data: { id: 1 }, contentType: 'application/json' });
    const writer = {
      writeAuthorityPass: jest.fn(async (_record: unknown) => undefined),
      writeAuthorityFail: jest.fn(async () => undefined),
      writeHttpCallSuccess: jest.fn(async (_record: unknown) => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    };
    const deps = {
      ...makeDeps({ audit: { writer: writer as never, subject: 'viewer' } }),
      guard: new AuthorityGuard(),
    };

    const res = await executeSkillAction({
      listings: [listing('billing-admin', ADMIN), listing('invoices')],
      input: { id: 1 },
      authInfo: VIEWER,
      deps,
    });

    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(writer.writeAuthorityPass.mock.calls[0][0]).toMatchObject({ skillId: 'invoices', actionId: 'getThing' });
    expect(writer.writeHttpCallSuccess.mock.calls[0][0]).toMatchObject({ skillId: 'invoices' });
  });

  describe('with a skills:filter flow that hides a listing skill from the caller', () => {
    beforeEach(() => {
      mockExecuteOperation.mockReset();
    });

    const auditWriter = () => ({
      writeAuthorityPass: jest.fn(async () => undefined),
      writeAuthorityFail: jest.fn(async (_record: unknown, _extras: unknown) => undefined),
      writeHttpCallSuccess: jest.fn(async () => undefined),
      writeHttpCallFailure: jest.fn(async () => undefined),
    });

    it('runs under the other listing skill when it admits the caller', async () => {
      const { entry, result } = await authorize(
        [listing('flagged'), listing('invoices')],
        'allow',
        scopeHidingSkills('flagged').visibleListings,
      );

      expect(result.granted).toBe(true);
      expect(entry.skillId).toBe('invoices');
    });

    it("returns the visible listing's denial when the hidden one is the only listing that admits the caller", async () => {
      const authorization = await authorize(
        [listing('invoices'), listing('billing-admin', ADMIN)],
        'allow',
        scopeHidingSkills('invoices').visibleListings,
      );

      expect(authorization.result.granted).toBe(false);
      expect(authorization.entry.skillId).toBe('billing-admin');
      expect(authorization.hidden).toBeUndefined();
    });

    it('runs the flow once per call, over every skill that lists the operation', async () => {
      const { visibleListings, filterRuns } = scopeHidingSkills('flagged');

      await authorize([listing('flagged'), listing('invoices')], 'allow', visibleListings);

      expect(filterRuns).toHaveBeenCalledTimes(1);
      expect(filterRuns.mock.calls[0][0]).toBe('skills:filter');
      expect(filterRuns.mock.calls[0][1].skills.map((skill) => skill.name)).toEqual(['flagged', 'invoices']);
    });

    it('denies a call, without checking a rule, when the flow hides every listing skill', async () => {
      const guard = { check: jest.fn() };

      const authorization = await authorizeAction({
        listings: [listing('flagged'), listing('also-flagged')],
        visibleListings: scopeHidingSkills('flagged', 'also-flagged').visibleListings,
        guard: guard as never,
        unprotectedOps: 'allow',
        authInfo: VIEWER,
        input: { id: 1 },
      });

      expect(authorization).toMatchObject({ hidden: true, result: { granted: false } });
      expect(authorization.entry.skillId).toBe('flagged');
      expect(guard.check).not.toHaveBeenCalled();
    });

    it('denies a listing whose skill is not registered', async () => {
      const noSkills = { skills: undefined, runFlowForOutput: jest.fn() } as unknown as SkillFilterScope;

      const authorization = await authorize([listing('invoices')], 'allow', visibleListingsWhenCalled(noSkills));

      expect(authorization.hidden).toBe(true);
      expect(noSkills.runFlowForOutput).not.toHaveBeenCalled();
    });

    it('answers as for an unknown action, sending nothing, and audits the denial', async () => {
      const writer = auditWriter();

      const res = await executeSkillAction({
        listings: [listing('flagged')],
        input: { id: 1 },
        authInfo: VIEWER,
        deps: makeDeps({
          visibleListings: scopeHidingSkills('flagged').visibleListings,
          audit: { writer: writer as never, subject: 'u' },
        }),
      });

      expect(res).toEqual({ ok: false, status: 0, error: unknownActionError('getThing') });
      expect(mockExecuteOperation).not.toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 0));
      expect(writer.writeAuthorityPass).not.toHaveBeenCalled();
      expect(writer.writeAuthorityFail).toHaveBeenCalledWith(
        expect.objectContaining({ skillId: 'flagged', actionId: 'getThing', subject: 'u' }),
        { reason: 'skills:filter hides every skill that lists the action' },
      );
    });
  });
});
