/**
 * Two skills with one id are served each at its own path, with its own text. Clients that name the id get the first, and
 * the start says so.
 */
import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, LogTransport, LogTransportInterface, Skill, type LogRecord } from '../../common';

const warnings: string[] = [];

@LogTransport({ name: 'SharedIdWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

@Skill({ name: 'runbook', description: 'Billing', instructions: 'Text of billing.', skillPath: ['billing', 'runbook'] })
class BillingRunbook {}
@Skill({ name: 'runbook', description: 'Support', instructions: 'Text of support.', skillPath: ['support', 'runbook'] })
class SupportRunbook {}

async function serve(first: object, second: object) {
  @App({ id: 'billing', name: 'Billing', skills: [first as never] })
  class BillingApp {}
  @App({ id: 'support', name: 'Support', skills: [second as never] })
  class SupportApp {}
  warnings.length = 0;
  return createTestFetchServer({
    info: { name: 'shared-id', version: '1.0.0' },
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    apps: [BillingApp, SupportApp],
  });
}

describe('two skills with one id', () => {
  it('are read, each at its own path, with their own text', async () => {
    const { handler } = await serve(BillingRunbook, SupportRunbook);

    for (const team of ['billing', 'support']) {
      const uri = `skill://${team}/runbook/SKILL.md`;
      const read = (await rpc20260728(handler, 'resources/read', { uri })).message;
      const got = (await rpc20260728(handler, 'skills/get', { uri })).message;

      expect(JSON.stringify(read)).toContain(`Text of ${team}.`);
      expect(JSON.stringify(got)).toContain(team === 'billing' ? 'Billing' : 'Support');
    }
  });

  it('are named in one warning at startup, and one skill of two apps is not', async () => {
    await serve(BillingRunbook, SupportRunbook);
    const told = warnings.filter((line) => line.includes('Two skills have the id'));
    await serve(BillingRunbook, BillingRunbook);

    expect(told).toEqual([
      expect.stringContaining('"runbook": skill://billing/runbook/SKILL.md and skill://support/runbook/SKILL.md'),
    ]);
    expect(warnings.filter((line) => line.includes('Two skills have the id'))).toEqual([]);
  });
});
