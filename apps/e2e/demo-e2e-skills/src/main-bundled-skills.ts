import { FrontMcp, LogLevel, registerBundledFiles, skillDir } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3126', 10);

registerBundledFiles({
  root: '/',
  widgets: {},
  skillFiles: {
    '/skills/deploy/SKILL.md': {
      text: '---\nname: deploy\ndescription: Deploy the app\n---\n\nDeploy it.\n',
      modifiedAt: 1,
    },
    '/skills/deploy/references/limits.md': { text: 'Up to 100.', modifiedAt: 1 },
  },
  skillLinks: {},
});

void skillDir('/skills/deploy').then((deploy) => {
  /** Serves a skill from files in memory, below `/`. */
  @FrontMcp({
    info: { name: 'Bundled Skills E2E', version: '0.1.0' },
    apps: [],
    skills: [deploy],
    logging: { level: LogLevel.Warn },
    http: { port },
    auth: { mode: 'public' },
  })
  class BundledSkillsServer {}
  void BundledSkillsServer;
});
