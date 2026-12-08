import { Duty, FrontMcp, LogLevel, type DutyInterface } from '@frontmcp/sdk';

import { LateProbeApp } from './apps/late-probe';

const port = parseInt(process.env['PORT'] ?? '3116', 10);

/** A server-level duty: one instance for the server, whose check every endpoint's /readyz runs. */
@Duty({ name: 'server-sweep', every: '1h', scope: 'machine' })
class ServerSweepDuty implements DutyInterface {
  async run(): Promise<void> {
    return undefined;
  }
}

/**
 * E2E server for `scope.registerHealthProbe()` after startup: a tool starts a feature that adds a /readyz check. Its
 * server-level duty adds one too; its lease lives in the folder the e2e sets (`FRONTMCP_HOME`).
 */
@FrontMcp({
  info: { name: 'Demo E2E Health Probes', version: '0.1.0' },
  apps: [LateProbeApp],
  providers: [ServerSweepDuty],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  health: { includeDetails: true },
})
export default class Server {}
