import { FrontMcp, LogLevel, skill, skillDir } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3125', 10);
const folders = process.env['SKILL_FOLDERS'] ?? '';

/** At the path of the `deploy` folder, but MCP does not serve it. */
const DeployForPeople = skill({
  id: 'deploy-for-people',
  name: 'deploy',
  description: 'How people deploy the app',
  instructions: 'Ask the release team.',
  visibility: 'http',
});

void Promise.all([skillDir(`${folders}/deploy`), skillDir(`${folders}/acme/billing/refunds`)]).then((skills) => {
  /** Serves the skills of two folders that the test writes. */
  @FrontMcp({
    info: { name: 'Skill Folders E2E', version: '0.1.0' },
    apps: [],
    skills: [DeployForPeople, ...skills],
    logging: { level: LogLevel.Warn },
    http: { port },
    auth: { mode: 'public' },
  })
  class SkillFoldersServer {}
  void SkillFoldersServer;
});
