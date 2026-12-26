import 'reflect-metadata';

import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import {
  App,
  connect,
  LogLevel,
  Tool,
  ToolContext,
  z,
  type CallToolResult,
  type ConnectOptions,
  type DirectClient,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

/** The users that were deleted, in turn. */
let purged: string[] = [];

@Tool({
  name: 'users.purge',
  description: 'Deletes a user account and its data',
  inputSchema: { id: z.string().refine((id) => id !== 'owner', 'the owner stays') },
  annotations: { destructiveHint: true },
})
class PurgeUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    purged.push(id);
    return { purged: id };
  }
}

@Tool({
  name: 'approvals.grant',
  description: 'Grants an approval for this session',
  inputSchema: { id: z.string() },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
class GrantApprovalTool extends ToolContext {
  async execute({ id }: { id: string }) {
    await this.approval.grantSessionApproval(id);
    return { granted: id };
  }
}

interface RunAnswer {
  status: string;
  runId?: string;
  approval?: { id: string };
  paused?: { call: { position: number } };
}

/** A call for each id. The tool refuses the arguments of a call for the owner, once a person approved it. */
const scriptFor = (...ids: string[]) =>
  `return await parallel(${JSON.stringify(ids)}, (id) => callTool('users.purge', { id }));`;

describe('CodeCall: approved calls whose arguments the tool refuses', () => {
  const clients: DirectClient[] = [];

  async function open(plugins: Array<ReturnType<typeof ApprovalPlugin.init>>, options?: Partial<ConnectOptions>) {
    const storage = { type: 'memory' as const };
    const codecall = CodeCallPlugin.init({ mode: 'codecall_only', runs: { storage }, review: { storage } });
    @App({ id: 'crm', name: 'CRM', tools: [PurgeUserTool, GrantApprovalTool], plugins: [codecall, ...plugins] })
    class CrmApp {}
    const client = await connect(
      {
        info: { name: 'codecall-approval-refused', version: '1.0.0' },
        apps: [CrmApp],
        logging: { level: LogLevel.Off },
        elicitation: { enabled: true },
      },
      { session: { id: `refused-${clients.length}`, user: { sub: 'ada' } }, ...options },
    );
    clients.push(client);
    return async (name: string, args: Record<string, unknown>) =>
      ((await client.callTool(name, args)) as CallToolResult).structuredContent as unknown as RunAnswer;
  }

  beforeEach(() => {
    purged = [];
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  /** Which calls the tool refuses, the ids, the ones it takes, and how many calls a person approves before the run ends. */
  const CASES: Array<[string, string[], string[], number]> = [
    ['one beside a call it takes', ['owner', 'u1'], ['u1'], 2],
    ['one between two calls it takes', ['u1', 'owner', 'u2'], ['u1', 'u2'], 3],
    ['each of them', ['owner', 'owner', 'owner'], [], 2],
  ];

  it.each(CASES)(
    'asks a person at the client once about a call, with %s refused',
    async (_which, ids, taken, questions) => {
      const asked: string[] = [];
      const onElicitation: ConnectOptions['onElicitation'] = async ({ message }) => {
        asked.push(message);
        return { action: 'accept', content: { approve: true } };
      };
      const call = await open([], { onElicitation });

      const answer = await call('codecall:execute', { script: scriptFor(...ids) });

      expect(asked).toHaveLength(questions);
      expect(purged.sort()).toEqual(taken);
      expect(answer).toMatchObject({
        status: 'tool_error',
        error: { message: expect.stringContaining('the owner stays') },
      });
    },
  );

  it.each(CASES)(
    'asks a person at the server once about a call, with %s refused',
    async (_which, ids, taken, questions) => {
      const call = await open([ApprovalPlugin.init({ storage: { type: 'memory' } })]);

      let answer = await call('codecall:execute', { script: scriptFor(...ids) });
      const approved = new Set<number | undefined>();
      let asked = 0;
      for (; answer.status === 'needs_approval' && asked < 10; asked++) {
        approved.add(answer.paused?.call.position);
        await call('approvals.grant', { id: answer.approval?.id });
        answer = await call('codecall:resume', { runId: answer.runId });
      }

      expect([asked, approved.size]).toEqual([questions, questions]);
      expect(purged.sort()).toEqual(taken);
      expect(answer).toMatchObject({
        status: 'tool_error',
        error: { message: expect.stringContaining('the owner stays') },
      });
    },
  );
});
