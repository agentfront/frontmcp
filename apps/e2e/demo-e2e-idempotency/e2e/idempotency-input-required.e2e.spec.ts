/**
 * E2E: an idempotent call that asks for input under protocol 2026-07-28 keeps its key for the retry that brings the
 * input. A hook after execute() that asks gets the answer on the retry, and the card is charged once.
 */
import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const PROTOCOL = '2026-07-28';

interface CallAnswer {
  result?: {
    resultType?: string;
    inputRequests?: Record<string, unknown>;
    requestState?: string;
    structuredContent?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

describe('Idempotent calls that ask for input E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;
  let token: string;
  let nextId = 1;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const oauth = await mockOAuth.start();
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-idempotency/src/main.ts',
      project: 'demo-e2e-idempotency',
      env: { IDP_PROVIDER_URL: oauth.baseUrl, IDP_EXPECTED_AUDIENCE: oauth.issuer },
      startupTimeout: 60_000,
    });
    token = await tokenFactory.createTestToken({ sub: 'dana', claims: { sub: 'dana' } });
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    await mockOAuth?.stop();
  });

  async function call(name: string, params: Record<string, unknown>, key: string): Promise<CallAnswer> {
    const response = await fetch(server.info.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: {
          name,
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: 'idempotency-e2e', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
            'frontmcp/idempotency-key': key,
          },
        },
      }),
    });
    const text = (await response.text()).trim();
    const data = text.startsWith('{')
      ? text
      : text
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice('data:'.length).trim())
          .pop();
    return JSON.parse(data ?? '{}') as CallAnswer;
  }

  async function chargeCount(): Promise<number> {
    const answer = await call('charge_count', { arguments: {} }, `count-${nextId}`);
    return (answer.result?.structuredContent as { count: number }).count;
  }

  it('gives the hook after execute() the input on the retry, without charging again', async () => {
    const before = await chargeCount();
    const asking = await call('receipt_after_charge', { arguments: { amount: 12 } }, 'receipt-ask-1');
    expect(asking.result?.resultType).toBe('input_required');
    const [inputKey] = Object.keys(asking.result?.inputRequests ?? {});

    const answered = await call(
      'receipt_after_charge',
      {
        arguments: { amount: 12 },
        inputResponses: { [inputKey]: { action: 'accept', content: { receipt: true } } },
        requestState: asking.result?.requestState,
      },
      'receipt-ask-1',
    );
    const repeat = await call('receipt_after_charge', { arguments: { amount: 12 } }, 'receipt-ask-1');
    const after = await chargeCount();

    expect(answered.result?.structuredContent).toMatchObject({ receipt: true });
    expect(repeat.result?.structuredContent).toEqual(answered.result?.structuredContent);
    expect(repeat.result?._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(after - before).toBe(1);
  });

  it('resumes a hook that edited the bill in place from the bill execute() returned, so the fee is added once', async () => {
    const before = await chargeCount();
    const asking = await call('tip_after_fee', { arguments: { amount: 30 } }, 'tip-fee-1');
    expect(asking.result?.resultType).toBe('input_required');
    const [inputKey] = Object.keys(asking.result?.inputRequests ?? {});

    const answered = await call(
      'tip_after_fee',
      {
        arguments: { amount: 30 },
        inputResponses: { [inputKey]: { action: 'accept', content: { tip: 3 } } },
        requestState: asking.result?.requestState,
      },
      'tip-fee-1',
    );

    expect(answered.result?.structuredContent).toMatchObject({ total: 31, tip: 3 });
    expect((await chargeCount()) - before).toBe(1);
  });

  it("numbers the resumed hook's question as the first run did, so it gets the tip and not the seat count", async () => {
    const before = await chargeCount();
    const seats = await call('seats_then_tip', { arguments: {} }, 'seats-tip-1');
    expect(Object.keys(seats.result?.inputRequests ?? {})).toEqual(['elicitation-1']);
    const tip = await call(
      'seats_then_tip',
      {
        arguments: {},
        inputResponses: { 'elicitation-1': { action: 'accept', content: { value: 2 } } },
        requestState: seats.result?.requestState,
      },
      'seats-tip-1',
    );
    expect(Object.keys(tip.result?.inputRequests ?? {})).toEqual(['elicitation-2']);

    const answered = await call(
      'seats_then_tip',
      {
        arguments: {},
        inputResponses: { 'elicitation-2': { action: 'accept', content: { value: 5 } } },
        requestState: tip.result?.requestState,
      },
      'seats-tip-1',
    );

    expect(answered.result?.structuredContent).toMatchObject({ seats: 2, tip: 5 });
    expect((await chargeCount()) - before).toBe(1);
  });

  it('refuses the retry of a call whose checkpoint could not be kept, without charging again', async () => {
    const before = await chargeCount();
    const asking = await call('ledger_units_after_charge', { arguments: { amount: 4 } }, 'ledger-units-1');
    expect(asking.result?.resultType).toBe('input_required');
    const [inputKey] = Object.keys(asking.result?.inputRequests ?? {});

    const answered = await call(
      'ledger_units_after_charge',
      {
        arguments: { amount: 4 },
        inputResponses: { [inputKey]: { action: 'accept', content: { receipt: true } } },
        requestState: asking.result?.requestState,
      },
      'ledger-units-1',
    );
    const after = await chargeCount();

    expect(answered.result).toMatchObject({ isError: true });
    expect(after - before).toBe(1);
  });
});
