/**
 * A request to the approval system names the call's arguments. For an `alwaysPrompt` tool the approval admits a call
 * with these arguments only, and the number of requests that wait for a decision is limited.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import {
  App,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type DirectAuthContext,
  type DirectMcpServer,
  type LogRecord,
} from '@frontmcp/sdk';
import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import { ApprovalRequiredError } from '../approval';
import ApprovalPlugin, { type ApprovalPluginOptions } from '../approval.plugin';
import { signatureHeaders, signingKeyOf } from '../external/webhook-signature';
import { type WebhookPayload } from '../types';
import { startApprovalReceiver, type ApprovalReceiver } from './helpers/approval-receiver';
import { throwingOnToolError } from './helpers/direct-call';

const SECRET = 'a-webhook-secret-of-at-least-32-chars';
const ALICE: DirectAuthContext = { sessionId: 'session-alice', user: { sub: 'alice' } };

const sent: string[] = [];
const warnings: string[] = [];

@Tool({
  name: 'send_money',
  description: 'Sends money',
  inputSchema: { to: z.string(), amount: z.number().default(1), note: z.string().optional() },
  approval: { required: true, alwaysPrompt: true },
})
class SendMoneyTool extends ToolContext {
  async execute({ to, amount }: { to: string; amount: number }) {
    sent.push(`${amount} to ${to}`);
    return { sent: amount };
  }
}

@Tool({ name: 'approve_money', inputSchema: {} })
class ApproveMoneyTool extends ToolContext {
  async execute() {
    await this.approval.grantSessionApproval('bank.send_money');
    return { approved: true };
  }
}

@LogTransport({ name: 'ApprovalWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.message.startsWith('ApprovalPlugin')) warnings.push(record.message);
  }
}

describe('the arguments of a call that needs an approval', () => {
  let receiver: ApprovalReceiver;
  let storage: RootStorage;
  let toolServer: DirectMcpServer;
  let callbackServer: (request: Request) => Promise<Response>;

  beforeEach(async () => {
    sent.length = 0;
    warnings.length = 0;
    receiver = await startApprovalReceiver();
    storage = createMemoryStorage();
    await storage.connect();
  });

  afterEach(async () => {
    await toolServer?.dispose();
    await receiver.close();
  });

  async function start(
    webhook: Partial<NonNullable<ApprovalPluginOptions['webhook']>> = {},
    name = 'approval-arguments',
  ) {
    const options: ApprovalPluginOptions = {
      storageInstance: storage,
      mode: 'webhook',
      webhook: { url: receiver.url, secret: SECRET, ...webhook },
    };
    @App({
      id: 'bank',
      name: 'Bank',
      plugins: [ApprovalPlugin.init(options)],
      tools: [SendMoneyTool, ApproveMoneyTool],
    })
    class BankApp {}
    const config = {
      info: { name, version: '1.0.0' },
      apps: [BankApp],
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    };
    toolServer = throwingOnToolError(await FrontMcpInstance.createDirect(config));
    callbackServer = await FrontMcpInstance.createFetchHandler(config);
  }

  const send = (args: Record<string, unknown>, authContext = ALICE) =>
    toolServer.callTool('send_money', args, { authContext }).catch((error: unknown) => error);

  const request = (index: number) => receiver.requests[index].json as unknown as WebhookPayload;

  async function decide(index: number, approved: boolean) {
    const body = JSON.stringify({ codeVerifier: request(index).codeVerifier, approved });
    const headers = { 'content-type': 'application/json', ...signatureHeaders(signingKeyOf(SECRET), body) };
    await callbackServer(new Request('http://localhost/approval/callback', { method: 'POST', headers, body }));
  }

  it('an approval admits one call with the arguments it was asked for, whatever their order', async () => {
    await start();
    await send({ to: 'ada', amount: 10 });
    await decide(0, true);

    expect(await send({ to: 'eve', amount: 10 })).toBeInstanceOf(ApprovalRequiredError);
    expect(sent).toEqual([]);
    expect(await send({ amount: 10, to: 'ada' })).toMatchObject({ structuredContent: { sent: 10 } });
    expect(await send({ to: 'ada', amount: 10 })).toBeInstanceOf(ApprovalRequiredError);
    expect(sent).toEqual(['10 to ada']);
  });

  it('an approval counts at the server that asked for it, not at another one on the store', async () => {
    await start();
    await send({ to: 'ada' });
    await decide(0, true);
    const desk = toolServer;

    await start({}, 'support');
    expect(await send({ to: 'ada' })).toBeInstanceOf(ApprovalRequiredError);
    expect(receiver.requests).toHaveLength(2);
    await toolServer.dispose();

    toolServer = desk;
    expect(await send({ to: 'ada' })).toMatchObject({ structuredContent: { sent: 1 } });
  });

  it('calls with other arguments send requests of their own, and each approval counts', async () => {
    await start();
    for (const to of ['ada', 'bob', 'ada']) await send({ to });

    expect([request(0), request(1)].map((payload) => payload.arguments)).toEqual([{ to: 'ada' }, { to: 'bob' }]);
    expect(receiver.requests).toHaveLength(2);

    await decide(0, true);
    await decide(1, true);
    await send({ to: 'bob' });
    await send({ to: 'ada' });
    expect(sent).toEqual(['1 to bob', '1 to ada']);
  });

  it('an approval that names no arguments, such as one of server code, admits any call', async () => {
    await start();
    await toolServer.callTool('approve_money', {}, { authContext: ALICE });

    expect(await send({ to: 'eve' })).toMatchObject({ structuredContent: { sent: 1 } });
  });

  it('an approval is for its call also where an argument is a number that JSON has no text for', async () => {
    await start();
    const withInfinity = (to: string) => JSON.parse(`{"to":"${to}","extra":1e999}`) as Record<string, unknown>;
    await send(withInfinity('ada'));
    await decide(0, true);

    expect(request(0).arguments).toEqual({ to: 'ada', extra: 'Infinity' });
    expect(await send(withInfinity('eve'))).toBeInstanceOf(ApprovalRequiredError);
    expect(await send(withInfinity('ada'))).toMatchObject({ structuredContent: { sent: 1 } });
    expect(sent).toEqual(['1 to ada']);
  });

  it('nobody is asked about a call whose arguments are nested too deep to show', async () => {
    await start();
    const extra = JSON.parse('['.repeat(100_000) + ']'.repeat(100_000)) as unknown;

    expect(await send({ to: 'eve', extra })).toBeInstanceOf(ApprovalRequiredError);
    expect(receiver.requests).toHaveLength(0);
  });

  it.each([
    ['with includeArguments: false', { includeArguments: false }, { to: 'ada' }],
    ['over 16 KiB', {}, { to: 'ada', note: 'x'.repeat(17_000) }],
  ])('leaves the arguments out of the request %s, and names their digest', async (_case, webhook, args) => {
    await start(webhook);
    await send(args);

    expect(request(0)).toMatchObject({ argumentsDigest: expect.any(String), argumentsOmitted: true });
    expect(request(0)).not.toHaveProperty('arguments');
  });

  it('sends no more requests than maxPendingRequests.perUser until one is decided, and says so once', async () => {
    await start({ maxPendingRequests: { perUser: 2 } });
    for (const to of ['a', 'b', 'c', 'd']) expect(await send({ to })).toBeInstanceOf(ApprovalRequiredError);
    expect(receiver.requests).toHaveLength(2);
    expect(warnings).toEqual([expect.stringContaining('webhook.maxPendingRequests')]);

    await decide(0, false);
    await send({ to: 'other user' }, { sessionId: 'session-bob', user: { sub: 'bob' } });
    expect(receiver.requests).toHaveLength(3);
  });

  it('frees the place of a decided request', async () => {
    await start({ maxPendingRequests: { perUser: 1 } });
    await send({ to: 'a' });
    await decide(0, true);
    await send({ to: 'b' });

    expect(receiver.requests).toHaveLength(2);
  });

  it('counts all callers without a user together', async () => {
    await start({ maxPendingRequests: { withoutUser: 2 } });
    for (const session of ['s-1', 's-2', 's-3']) {
      await send({ to: 'ada' }, { sessionId: session, user: { sub: `anon:${session}` } });
    }

    expect(receiver.requests).toHaveLength(2);
  });
});
