/**
 * Where people auth puts its sign-in token at startup (`http.auth.people.startupToken`): on stderr while stderr is a
 * terminal, by default; anyway with `'stderr'`; never with `'off'`.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, HttpRoute, HttpRouteContext, LogLevel, type FrontMcpConfigInput } from '../../common';

@HttpRoute({ method: 'GET', path: '/board' })
class BoardRoute extends HttpRouteContext {
  handle() {
    return 'the board';
  }
}

@App({ id: 'desk', name: 'Desk', routes: [BoardRoute] })
class DeskApp {}

const TOKEN_LINE = /people sign-in token: [A-Za-z0-9_-]{43}/;

function configWith(startupToken?: 'terminal' | 'stderr' | 'off'): FrontMcpConfigInput {
  return {
    info: { name: 'startup-token', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    http: { auth: { people: { mode: 'loopback-token', store: false, ...(startupToken ? { startupToken } : {}) } } },
  };
}

describe('the people sign-in token at startup', () => {
  const servers: TestFetchServer[] = [];
  let written: string[];
  let terminal: PropertyDescriptor | undefined;

  beforeEach(() => {
    written = [];
    terminal = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
  });

  afterEach(async () => {
    await disposeServers(servers.splice(0));
    jest.restoreAllMocks();
    if (terminal) Object.defineProperty(process.stderr, 'isTTY', terminal);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
  });

  function stderrIsTerminal(isTTY: boolean): void {
    Object.defineProperty(process.stderr, 'isTTY', { value: isTTY, configurable: true });
  }

  async function printedWith(startupToken?: 'terminal' | 'stderr' | 'off'): Promise<boolean> {
    servers.push(await createTestFetchServer(configWith(startupToken)));
    return written.some((line) => TOKEN_LINE.test(line));
  }

  it('is printed on stderr while stderr is a terminal', async () => {
    stderrIsTerminal(true);
    expect(await printedWith()).toBe(true);
  });

  it('is not printed when stderr goes to a log or a pipe', async () => {
    stderrIsTerminal(false);
    expect(await printedWith()).toBe(false);
  });

  it("is printed anyway with startupToken: 'stderr'", async () => {
    stderrIsTerminal(false);
    expect(await printedWith('stderr')).toBe(true);
  });

  it("is never printed on an edge runtime, with startupToken: 'stderr' too, since its stderr is a log", async () => {
    (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'test';
    try {
      stderrIsTerminal(true);
      expect(await printedWith('stderr')).toBe(false);
      expect(await printedWith()).toBe(false);
    } finally {
      delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
    }
  });

  it("is never printed with startupToken: 'off'", async () => {
    stderrIsTerminal(true);
    expect(await printedWith('off')).toBe(false);
  });
});
