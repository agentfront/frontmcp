import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { SkillsE2EApp } from './apps/skills';

const port = parseInt(process.env['PORT'] ?? '3108', 10);
const audience = process.env['SKILLS_JWT_AUDIENCE'];

@FrontMcp({
  info: { name: 'Demo E2E Skills (bearer)', version: '0.1.0' },
  apps: [SkillsE2EApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  skillsConfig: {
    enabled: true,
    auth: 'bearer',
    jwt: {
      issuer: process.env['SKILLS_JWT_ISSUER'] ?? 'http://localhost',
      jwksUrl: process.env['SKILLS_JWKS_URL'],
      ...(audience && { audience }),
    },
  },
})
export default class Server {}
