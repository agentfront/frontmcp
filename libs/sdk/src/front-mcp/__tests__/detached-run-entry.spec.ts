/** The entry of a server, run again for one detached job run: what it does after the start of its server is not done. */
import 'reflect-metadata';

import { RUN_JOB_ENV_VAR } from '../detached-job.flag';
import { FrontMcpInstance } from '../front-mcp';

const mockRun = jest.fn(async () => 1);
jest.mock('../../job/runner/detached-job.worker.js', () => ({ runDetachedJob: mockRun }), { virtual: true });

const config = { info: { name: 'jobs', version: '1.0.0' }, apps: [] };

describe('an entry that a detached job runner runs again', () => {
  const codeBefore = process.exitCode;

  beforeEach(() => {
    process.env[RUN_JOB_ENV_VAR] = 'run-1';
    jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    delete process.env[RUN_JOB_ENV_VAR];
    process.exitCode = codeBefore;
    jest.restoreAllMocks();
  });

  it.each([
    ['bootstrap()', () => FrontMcpInstance.bootstrap(config as never)],
    ['runStdio()', () => FrontMcpInstance.runStdio(config as never)],
    ['runUnixSocket()', () => FrontMcpInstance.runUnixSocket({ ...config, socketPath: '/tmp/jobs.sock' } as never)],
  ])('does not go on after %s, and ends with the code of the run', async (_name, start) => {
    const exitListeners = jest.spyOn(process, 'once');
    const goesOn = jest.fn();
    void start().then(goesOn, goesOn);
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(goesOn).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);

    const [, onExit] = exitListeners.mock.calls.find(([event]) => event === 'exit') as unknown as [string, () => void];
    process.removeListener('exit', onExit);
    process.exitCode = 13;
    onExit();
    expect(process.exitCode).toBe(1);
  });
});
