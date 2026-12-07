/**
 * A workflow whose steps every run fails on (a `dependsOn` naming no step of it, a cycle, a duplicate step id) is
 * reported when the server starts, with a warning; it used to show only when a run started. The server still starts,
 * and such a run still fails as it did.
 */
import 'reflect-metadata';

import { inspect } from 'node:util';

import { rejectOnToolError } from '../../__test-utils__/helpers/direct-call.helpers';
import {
  App,
  Job,
  JobContext,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Workflow,
  type LogRecord,
} from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const warnings: string[] = [];

@LogTransport({ name: 'WorkflowDagCapture', description: 'Captures warnings for assertions' })
class CaptureWarnings extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level !== LogLevel.Warn) return;
    warnings.push(
      [record.message, ...record.args].map((value) => (typeof value === 'string' ? value : inspect(value))).join(' '),
    );
  }
}

@Job({ name: 'noop', inputSchema: {}, outputSchema: {} })
class NoopJob extends JobContext {
  async execute() {
    return {};
  }
}

@Workflow({ name: 'dangling', steps: [{ id: 'a', jobName: 'noop', dependsOn: ['missing'] }] })
class DanglingWorkflow {}

@Workflow({
  name: 'circular',
  steps: [
    { id: 'a', jobName: 'noop', dependsOn: ['b'] },
    { id: 'b', jobName: 'noop', dependsOn: ['a'] },
  ],
})
class CircularWorkflow {}

@Workflow({ name: 'sound', steps: [{ id: 'a', jobName: 'noop' }] })
class SoundWorkflow {}

@App({ id: 'dags', name: 'Dags', jobs: [NoopJob], workflows: [DanglingWorkflow, CircularWorkflow, SoundWorkflow] })
class DagsApp {}

describe('workflow steps checked at startup', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'workflow-dag-startup', version: '1.0.0' },
      apps: [DagsApp],
      logging: { level: LogLevel.Warn, transports: [CaptureWarnings], enableConsole: false },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it('warns about each workflow every run of which fails, naming the problem', () => {
    const dag = warnings.filter((line) => line.includes('fails every run'));

    expect(dag).toEqual([
      expect.stringContaining('Workflow "dangling" fails every run: Step "a" depends on unknown step "missing"'),
      expect.stringContaining('Workflow "circular" fails every run: Workflow has a cycle involving step "a"'),
    ]);
  });

  it('still starts, runs the sound workflow, and fails a run of the broken one as before', async () => {
    const sound = await server.callTool('execute_workflow', { name: 'sound' });
    expect(sound.structuredContent).toMatchObject({ state: 'completed' });

    await expect(rejectOnToolError(server.callTool('execute_workflow', { name: 'dangling' }))).rejects.toThrow(
      'depends on unknown step "missing"',
    );
  });
});
