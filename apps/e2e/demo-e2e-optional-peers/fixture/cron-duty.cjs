// A container whose duty runs on a cron schedule, loaded from the built @frontmcp/sdk as a project installs it.
require('reflect-metadata');
const { App, createContainer, Duty } = require('@frontmcp/sdk');

class WeekdayReportDuty {
  run() {}
}
Duty({ cron: '0 9 * * 1-5', timezone: 'Europe/Berlin', scope: 'machine' })(WeekdayReportDuty);

class ReportsApp {}
App({ id: 'reports', name: 'Reports', providers: [WeekdayReportDuty] })(ReportsApp);

createContainer({ info: { name: 'optional-peers-cron', version: '1.0.0' }, apps: [ReportsApp], runDuties: true }).then(
  async (container) => {
    console.log('started');
    await container.dispose();
  },
  (error) => {
    console.log(`failed: ${error.code}: ${error.message}`);
    process.exitCode = 1;
  },
);
