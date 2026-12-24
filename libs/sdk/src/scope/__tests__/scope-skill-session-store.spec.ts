/** A server with a session store keeps the active skills of a session in the session's record. */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { App, frontMcpMetadataSchema, LogLevel, Skill, SkillContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../scope.instance';

@Skill({ name: 'triage', description: 'Triage', instructions: 'Triage.' })
class TriageSkill extends SkillContext {}

@App({ id: 'desk', name: 'Desk', skills: [TriageSkill] })
class DeskApp {}

describe('the active skills of a session in a scope', () => {
  let dir: string;
  let host: FrontMcpInstance;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-skill-session-'));
    host = new FrontMcpInstance(
      frontMcpMetadataSchema.parse({
        info: { name: 'skill-session', version: '1.0.0' },
        apps: [DeskApp],
        transport: { persistence: { sqlite: { path: path.join(dir, 'sessions.db') } } },
        logging: { level: LogLevel.Off },
      }),
    );
    await host.ready;
  });

  afterAll(async () => {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  it('are written to its record', async () => {
    const { skillSession, skills, transportService } = host.getPrimaryScope() as Scope;
    const loaded = await skills?.loadSkill('triage');
    if (!transportService || !skillSession || !loaded) throw new Error('expected a server that keeps skill sessions');
    await transportService.withStoredSession('s1', (store) =>
      store.set('s1', {
        session: { id: 's1', authorizationId: 'auth', protocol: 'streamable-http', createdAt: 1, nodeId: 'node' },
        authorizationId: 'auth',
        createdAt: 1,
        lastAccessedAt: 1,
        skillSession: '',
      }),
    );

    await skillSession.runWithSession('s1', async () => {
      skillSession.activateSkill('triage', loaded.skill, loaded);
    });

    const record = await transportService.withStoredSession('s1', (store) => store.get('s1'));
    expect(record?.skillSession).toContain('"activeSkillName":"triage"');
  });
});
