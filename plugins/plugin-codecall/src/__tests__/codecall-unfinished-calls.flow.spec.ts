/**
 * What an answer that ends a run says of the calls that had not ended by then. After one of the review or the budgets a
 * call that had not got to its tool does not run; after another failure it goes on, and is named as under way.
 */
import 'reflect-metadata';

import {
  App,
  connect,
  LogLevel,
  Plugin,
  PublicMcpError,
  Tool,
  ToolContext,
  ToolHook,
  z,
  type CallToolResult,
  type ConnectOptions,
  type DirectClient,
} from '@frontmcp/sdk';

import { CodeCallBudgetStore } from '../budgets/budget-store';
import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput, CodeCallVmRuntime } from '../codecall.types';
import { KeptValueStore } from '../kept-values/kept-value.store';

jest.setTimeout(60_000);

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};
type Place = 'hook' | 'tool';
/** Where the call of `labels.mail` waits, before its tool or in it, until the test releases it, and how many went out. */
let mail: { heldAt: Place; waits: ReturnType<typeof gate>; released: ReturnType<typeof gate>; sent: number };
/** Whether `labels.ready` answered, which it does once the mail waits. */
let isReady = false;
/** How many labels `labels.void` voided. */
let voided = 0;

async function heldAt(place: Place): Promise<void> {
  if (mail.heldAt !== place) return;
  mail.waits.open();
  await mail.released.opened;
}

const label = { id: z.string() };

@Tool({ name: 'labels.mail', description: 'Sends the label of an order by mail', inputSchema: label })
class MailLabelTool extends ToolContext {
  async execute(_input: { id: string }) {
    await heldAt('tool');
    mail.sent += 1;
    return { sent: 1 };
  }
}

@Tool({
  name: 'labels.ready',
  description: 'Waits until the printer is ready',
  inputSchema: {},
  annotations: { readOnlyHint: true },
})
class PrinterReadyTool extends ToolContext {
  async execute() {
    await mail.waits.opened;
    this.reportRecordsChanged(1);
    isReady = true;
    return { order: 2 };
  }
}

@Tool({ name: 'labels.print', description: 'Prints the label of an order', inputSchema: label })
class PrintLabelTool extends ToolContext {
  async execute(_input: { id: string }) {
    return { printed: 1 };
  }
}

@Tool({
  name: 'labels.void',
  description: 'Voids the label of an order',
  inputSchema: label,
  annotations: { destructiveHint: true },
})
class VoidLabelTool extends ToolContext {
  async execute(_input: { id: string }) {
    voided += 1;
    return { voided: true };
  }
}

@Tool({ name: 'labels.scan', description: 'Scans a label', inputSchema: {}, annotations: { readOnlyHint: true } })
class ScanLabelTool extends ToolContext {
  async execute(): Promise<never> {
    throw new PublicMcpError('No label in the scanner', 'NO_LABEL', 404);
  }
}

/** Whether `labels.reprint` is on, which `labels.unlock` turns on. */
let isUnlocked = false;

@Tool({
  name: 'labels.reprint',
  description: 'Prints a label again',
  inputSchema: {},
  enabled: { get: () => isUnlocked, subscribe: () => () => undefined },
})
class ReprintLabelTool extends ToolContext {
  async execute() {
    await heldAt('tool');
    return { printed: 1 };
  }
}

@Tool({ name: 'labels.unlock', description: 'Unlocks the printer', inputSchema: {} })
class UnlockPrinterTool extends ToolContext {
  async execute() {
    isUnlocked = true;
    return { unlocked: true };
  }
}

/** Holds a mail, or a label to print again or to void, before its tool. */
@Plugin({ name: 'mail-holder' })
class MailHolderPlugin {
  @ToolHook.Will('execute')
  async hold(flowCtx: { rawInput?: { request?: { params?: { name?: string } } } }) {
    const name = flowCtx.rawInput?.request?.params?.name ?? '';
    if (['labels.mail', 'labels.reprint', 'labels.void'].includes(name)) await heldAt('hook');
  }
}

interface Answer {
  status: string;
  reason?: string;
  paused?: object;
  error?: { message: string };
  findings?: Array<{ rule: string; message: string; suggestion?: string }>;
}

const oneRecord = {
  limits: [
    {
      name: 'records',
      counts: 'recordsChanged' as const,
      limit: 1,
      windowSeconds: 3600,
      onExceeded: 'denied' as const,
    },
  ],
  storage: { type: 'memory' as const },
};
/** What an answer says of the mail, which is the script's `call`. */
const unfinishedAt = (call: number): Record<Place, string> => ({
  hook: `Did not run, as the run ended first: call ${call} ("labels.mail")`,
  tool:
    `Still under way when the run ended: call ${call} ("labels.mail"); ` +
    'check the effect of each before you send it again',
});
const UNFINISHED = unfinishedAt(1);
/** A script that starts a mail, and goes on with `then` beside it once the mail waits. The `first` branch starts first. */
const besideMail = (then: string, first: 'mail' | 'other' = 'mail') =>
  `return await parallel(${first === 'mail' ? "['mail', 'other']" : "['other', 'mail']"}, async (what) => {\n` +
  "  if (what === 'mail') return await callTool('labels.mail', { id: 'o1' });\n" +
  "  const ready = await callTool('labels.ready', {});\n" +
  `  ${then}\n});`;
/** A script that fails beside a call of a tool that was off as the run started. */
const BESIDE_REPRINT =
  "await callTool('labels.unlock', {});\n" +
  besideMail("throw new Error('No label left');").replace("'labels.mail', { id: 'o1' }", "'labels.reprint', {}");

describe('calls that had not ended as their run did', () => {
  let client: DirectClient | undefined;
  const onElicitation = jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } }));

  const run = async (
    place: Place,
    script: string,
    options: CodeCallPluginOptionsInput = {},
    runtime: CodeCallVmRuntime = 'node-vm',
  ): Promise<Answer> => {
    mail = { heldAt: place, waits: gate(), released: gate(), sent: 0 };
    isReady = false;
    isUnlocked = false;
    voided = 0;
    const codecall = CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { preset: 'secure', runtime, timeoutMs: 1000 },
      runs: { enabled: false },
      ...options,
    });
    @App({
      id: 'shop',
      name: 'Shop',
      tools: [
        MailLabelTool,
        PrinterReadyTool,
        PrintLabelTool,
        VoidLabelTool,
        ScanLabelTool,
        ReprintLabelTool,
        UnlockPrinterTool,
      ],
      plugins: [codecall, MailHolderPlugin],
    })
    class ShopApp {}
    client = await connect(
      {
        info: { name: 'codecall-unfinished-calls', version: '1.0.0' },
        apps: [ShopApp],
        logging: { level: LogLevel.Off },
        elicitation: { enabled: true },
      },
      { session: { id: 'unfinished', user: { sub: 'ada' } }, onElicitation },
    );
    const answer = (await client.callTool('codecall:execute', { script })) as CallToolResult;
    return answer.structuredContent as unknown as Answer;
  };

  /** How many mails went out once the held one goes on after the answer. */
  const sentAfterwards = async () => {
    mail.released.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return mail.sent;
  };

  beforeEach(() => onElicitation.mockClear());

  afterEach(async () => {
    jest.restoreAllMocks();
    await client?.close();
    client = undefined;
  });

  const places: Array<[Place, number]> = [
    ['hook', 0],
    ['tool', 1],
  ];

  it.each(
    places.flatMap(([place, sent]) => [
      [place, sent, 'node-vm', { review: {} }] as const,
      // Only an approval ends a script on the interpreter while the calls beside it go on
      [
        place,
        sent,
        'interpreter',
        { review: { timeoutMs: 500 }, runs: { storage: { type: 'memory' as const } } },
      ] as const,
    ]),
  )(
    'says it for a call that needs an approval beside a mail in a %s (sent: %i), on %s',
    async (place, sent, runtime, options) => {
      // A run that can pause gives the results in the order of the calls: the mail would hold up those after it
      const first = runtime === 'interpreter' ? 'other' : 'mail';
      const answer = await run(
        place,
        besideMail("return await callTool('labels.void', { id: 'o' + ready.order });", first),
        options,
        runtime,
      );

      const only = 'only labels.void and the other calls that did not run, in a new script';
      const unfinished = unfinishedAt(runtime === 'interpreter' ? 2 : 1)[place];
      expect(answer).toMatchObject({ status: 'needs_changes', findings: [{ rule: 'approval-after-effects' }] });
      expect(answer).not.toHaveProperty('paused');
      expect(answer.findings?.[0]).toMatchObject(
        place === 'hook'
          ? {
              message: 'Tool "labels.void" needs a person\'s approval, which this run could not wait for',
              suggestion: `Send ${only}. ${unfinished}`,
            }
          : {
              message:
                'Tool "labels.void" needs a person\'s approval, but labels.mail already started in this script; once ' +
                'approved, the whole script, labels.mail included, would run again',
              suggestion: `labels.mail already started; send ${only}. ${unfinished}`,
            },
      );
      expect(onElicitation).not.toHaveBeenCalled();
      expect(await sentAfterwards()).toBe(sent);
    },
  );

  it.each(places)('says it when the budgets cannot be read beside a mail in a %s', async (place, sent) => {
    jest.spyOn(CodeCallBudgetStore.prototype, 'exceededOf').mockImplementation(async () => {
      if (isReady) throw new Error('connection refused');
      return [];
    });

    const answer = await run(place, besideMail("return await callTool('labels.print', { id: 'o2' });"), {
      budgets: { ...oneRecord, limits: [{ ...oneRecord.limits[0], limit: 10 }] },
    });

    const before =
      place === 'hook'
        ? 'Calls before this one in the script may already have run'
        : 'labels.mail already started in this script';
    expect(answer).toMatchObject({ status: 'denied', findings: [{ rule: 'budget-unavailable' }] });
    expect(answer.findings?.[0]?.suggestion).toBe(
      `${before}; once the budget store answers, send only the calls that did not run, in a new script. ${UNFINISHED[place]}`,
    );
    expect(await sentAfterwards()).toBe(sent);
  });

  it.each(places)('says it when a budget stops a call at its tool beside a mail in a %s', async (place, sent) => {
    jest.spyOn(CodeCallBudgetStore.prototype, 'exceededOf').mockResolvedValue([]);

    const answer = await run(place, besideMail("return await callTool('labels.print', { id: 'o2' });"), {
      budgets: oneRecord,
    });

    expect(answer.status).toBe('tool_error');
    expect(answer.error?.message).toMatch(/so the call to labels\.print did not run \(Once the window resets, /);
    expect(answer.error?.message.split('not the calls that already ran')[1]).toBe(`. ${UNFINISHED[place]})`);
    expect(await sentAfterwards()).toBe(sent);
  });

  it.each(places)('says it beside another finding of the review with a mail in a %s', async (place, sent) => {
    const answer = await run(place, besideMail("return await callTool('labels.print', { id: ready.order });"), {
      review: {},
    });

    expect(answer).toMatchObject({ status: 'needs_changes', findings: [{ rule: 'input-schema' }, {}] });
    expect(answer.findings?.[1]).toEqual({ rule: 'unfinished-calls', message: UNFINISHED[place] });
    expect(await sentAfterwards()).toBe(sent);
  });

  const failures: Array<[string, string, string]> = [
    ['the script failed', "throw new Error('No label left');", 'No label left'],
    ['a tool failed', "return await callTool('labels.scan', {});", 'No label in the scanner'],
    [
      'the time is up',
      'return 1;',
      'Script execution timed out after 1000ms (1 tool call was still running; the script did not receive the result, ' +
        'and the effects are not rolled back)',
    ],
  ];
  it.each(places.flatMap(([place]) => failures.map((failure) => [place, ...failure] as const)))(
    'names a mail in a %s when %s, and leaves it to go on',
    async (place, _why, then, message) => {
      const answer = await run(place, besideMail(then));

      expect(answer.error?.message).toBe(`${message}. ${UNFINISHED.tool}`);
      expect(await sentAfterwards()).toBe(1);
    },
  );

  it.each(failures.slice(0, 2))('says only why when %s and no call was left', async (_why, then, message) => {
    const answer = await run('hook', `await callTool('labels.print', { id: 'o1' });\n${then}`);

    expect(answer.error?.message).toBe(message);
  });

  it.each<[Place, string]>([
    ['hook', 'call 2'],
    ['tool', 'call 2 ("labels.reprint")'],
  ])('names a tool that was off as the run started only once its call is in it: held in a %s', async (place, told) => {
    const answer = await run(place, BESIDE_REPRINT);

    expect(answer.error?.message).toBe(
      `No label left. Still under way when the run ended: ${told}; check the effect of each before you send it again`,
    );
    mail.released.open();
  });

  it.each([
    ['the script fails', "throw new Error('No label left');"],
    ['the review stops the script', "return await callTool('labels.print', { id: ready.order });"],
  ])('leaves an approved call to go on when %s beside it, and names it as under way', async (_why, then) => {
    const answer = await run('hook', besideMail(then).replace("'labels.mail'", "'labels.void'"), { review: {} });

    expect(onElicitation).toHaveBeenCalledTimes(1);
    expect(answer.error?.message ?? answer.findings?.at(-1)?.message).toMatch(
      /Still under way when the run ended: call 1 \("labels\.void"\); check the effect of each before you send it again$/,
    );
    await sentAfterwards();
    expect(voided).toBe(1);
  });

  it.each([
    ['the script fails', "throw new Error('No label left');"],
    ['the review stops the script', "return await callTool('labels.print', { id: ready.order });"],
    ['the time is up', 'return 1;'],
  ])('names a call whose budget is still being checked when %s: it does not run', async (_why, then) => {
    jest
      .spyOn(CodeCallBudgetStore.prototype, 'exceededOf')
      .mockImplementationOnce(async () => {
        await heldAt('hook');
        return [];
      })
      .mockResolvedValue([]);

    const answer = await run('hook', besideMail(then), {
      budgets: { ...oneRecord, limits: [{ ...oneRecord.limits[0], limit: 10 }] },
      review: {},
    });

    expect(answer.error?.message ?? answer.findings?.at(-1)?.message).toContain(UNFINISHED.hook);
    expect(await sentAfterwards()).toBe(0);
  });

  it('names a value it was still keeping when the time is up', async () => {
    const written = gate();
    jest.spyOn(KeptValueStore.prototype, 'keep').mockImplementation(() => written.opened);

    const answer = await run('hook', "await keep('labels', 3);\nreturn 'done';");
    written.open();

    expect(answer).toMatchObject({ status: 'timeout' });
    expect(answer.error?.message).toMatch(
      /\. Still being kept when the run ended: "labels"; a new script needs another name for it$/,
    );
  });

  it('says what the calls did as the run pauses, not what they had done as the finding was noted', async () => {
    jest
      .spyOn(CodeCallBudgetStore.prototype, 'exceededOf')
      .mockResolvedValueOnce([])
      .mockImplementationOnce(async () => {
        void mail.waits.opened.then(() => mail.released.open());
        throw new Error('connection refused');
      })
      .mockResolvedValue([]);
    const script =
      "return await parallel(['o1', 'o2'], async (id) =>\n" +
      "  id === 'o1' ? await callTool('labels.mail', { id }) : await callTool('labels.print', { id }),\n" +
      ');';

    const answer = await run('tool', script, {
      budgets: { ...oneRecord, limits: [{ ...oneRecord.limits[0], limit: 10 }] },
      runs: { storage: { type: 'memory' } },
    });

    expect(answer).toMatchObject({ status: 'denied', paused: { call: { position: 2 } } });
    expect(answer.findings?.[0]?.suggestion).toMatch(
      /^labels\.mail already ran in this script; once .* "paused", codecall:resume/,
    );
  });
});
