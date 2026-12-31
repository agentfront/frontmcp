import { FrontMcp, LogLevel, skillDir } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3125', 10);
const folders = process.env['SKILL_FOLDERS'] ?? '';

void Promise.all([skillDir(`${folders}/deploy`), skillDir(`${folders}/acme/billing/refunds`)]).then((skills) => {
  /** Serves the skills of two folders that the test writes. */
  @FrontMcp({
    info: { name: 'Skill Folders E2E', version: '0.1.0' },
    apps: [],
    skills,
    logging: { level: LogLevel.Warn },
    http: { port },
    auth: { mode: 'public' },
  })
  class SkillFoldersServer {}
  void SkillFoldersServer;
});
