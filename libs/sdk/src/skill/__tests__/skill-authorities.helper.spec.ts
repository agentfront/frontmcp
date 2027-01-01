/**
 * Skill Authorities Enforcement Tests
 *
 * Verifies `@Skill({ authorities })` enforcement mirrors the tool/resource
 * pattern:
 *   - assertSkillAuthorized denies an unauthorized caller (AuthorityDeniedError,
 *     MCP code -32003) and allows an authorized one.
 *   - filterSkillsByAuthorities hides skills the caller can't discover.
 *   - Skills WITHOUT `authorities` are never gated.
 *   - When no authorities engine is configured, a skill with `authorities` is
 *     refused and left out of discovery.
 */

import 'reflect-metadata';

import {
  AuthoritiesContextBuilder,
  AuthoritiesEngine,
  AuthoritiesEvaluatorRegistry,
  AuthoritiesProfileRegistry,
  AuthorityDeniedError,
} from '@frontmcp/auth';

import { createProviderRegistryWithScope } from '../../__test-utils__/fixtures/scope.fixtures';
import { Skill, SkillContext, type ScopeEntry, type SkillContent } from '../../common';
import {
  assertSkillAuthorized,
  filterSkillsByAuthorities,
  getSkillAuthorities,
  skillsServedTo,
} from '../skill-authorities.helper';
import SkillRegistry from '../skill.registry';

class MockSkillContext extends SkillContext {
  override async loadInstructions(): Promise<string> {
    return this.metadata.instructions as string;
  }

  override async build(): Promise<SkillContent> {
    return {
      id: this.skillId,
      name: this.skillName,
      description: this.metadata.description,
      instructions: await this.loadInstructions(),
      tools: this.getToolRefs().map((t) => ({ name: t.name, purpose: t.purpose })),
    };
  }
}

/** The parts of a scope that say which apps a caller was granted: no app here needs a grant. */
const APPS_OF_SCOPE = {
  apps: { getApps: () => [] },
  auth: undefined,
  fullPath: '',
  skills: undefined,
} as unknown as Pick<ScopeEntry, 'apps' | 'auth' | 'fullPath' | 'skills'>;

/** Build a real authorities engine + context builder with an `admin` profile. */
function buildAuthoritiesScope() {
  const profiles = new AuthoritiesProfileRegistry();
  profiles.registerAll({ admin: { roles: { any: ['admin', 'superadmin'] } } });
  const evaluators = new AuthoritiesEvaluatorRegistry();
  const engine = new AuthoritiesEngine(profiles, evaluators);
  const ctxBuilder = new AuthoritiesContextBuilder({
    claimsMapping: { roles: 'roles', permissions: 'permissions' },
  });
  return {
    ...APPS_OF_SCOPE,
    authoritiesEngine: engine,
    authoritiesContextBuilder: ctxBuilder,
    authoritiesScopeMapping: undefined,
  };
}

const NO_ENGINE_SCOPE = {
  ...APPS_OF_SCOPE,
  authoritiesEngine: undefined,
  authoritiesContextBuilder: undefined,
  authoritiesScopeMapping: undefined,
};

async function buildRegistry(...more: Array<typeof MockSkillContext>) {
  @Skill({
    name: 'admin-skill',
    description: 'Restricted to admins',
    instructions: 'Admin-only workflow',
    authorities: { roles: { any: ['admin'] } },
  })
  class AdminSkill extends MockSkillContext {}

  @Skill({
    name: 'public-skill',
    description: 'No authorities — open to all',
    instructions: 'Public workflow',
  })
  class PublicSkill extends MockSkillContext {}

  const providers = await createProviderRegistryWithScope();
  const owner = { kind: 'app' as const, id: 'test-app', ref: Symbol('test') };
  const registry = new SkillRegistry(providers, [AdminSkill, PublicSkill, ...more], owner);
  await registry.ready;
  return registry;
}

const ADMIN_AUTH = { user: { sub: 'admin-user', roles: ['admin'] } };
const VIEWER_AUTH = { user: { sub: 'viewer', roles: ['viewer'] } };

describe('skill authorities enforcement', () => {
  describe('getSkillAuthorities', () => {
    it('returns the authorities metadata for a gated skill', async () => {
      const registry = await buildRegistry();
      const adminSkill = registry.findByName('admin-skill')!;
      expect(getSkillAuthorities(adminSkill)).toEqual({ roles: { any: ['admin'] } });
    });

    it('returns undefined for a skill without authorities', async () => {
      const registry = await buildRegistry();
      const publicSkill = registry.findByName('public-skill')!;
      expect(getSkillAuthorities(publicSkill)).toBeUndefined();
    });
  });

  describe('assertSkillAuthorized — direct load/read deny', () => {
    it('allows an authorized caller to load a gated skill', async () => {
      const registry = await buildRegistry();
      const scope = buildAuthoritiesScope();
      const adminSkill = registry.findByName('admin-skill')!;
      await expect(assertSkillAuthorized(scope, adminSkill, ADMIN_AUTH)).resolves.toBeUndefined();
    });

    it('denies an unauthorized caller with AuthorityDeniedError (-32003)', async () => {
      const registry = await buildRegistry();
      const scope = buildAuthoritiesScope();
      const adminSkill = registry.findByName('admin-skill')!;

      await expect(assertSkillAuthorized(scope, adminSkill, VIEWER_AUTH)).rejects.toBeInstanceOf(AuthorityDeniedError);

      try {
        await assertSkillAuthorized(scope, adminSkill, VIEWER_AUTH);
        throw new Error('expected denial');
      } catch (err) {
        expect(err).toBeInstanceOf(AuthorityDeniedError);
        const denied = err as AuthorityDeniedError;
        expect(denied.mcpErrorCode).toBe(-32003);
        expect(denied.entryType).toBe('Skill');
        expect(denied.toJsonRpcError().code).toBe(-32003);
      }
    });

    it('is a no-op for a skill without authorities', async () => {
      const registry = await buildRegistry();
      const scope = buildAuthoritiesScope();
      const publicSkill = registry.findByName('public-skill')!;
      await expect(assertSkillAuthorized(scope, publicSkill, VIEWER_AUTH)).resolves.toBeUndefined();
    });

    it('refuses a skill that declares authorities while no engine is configured to check them', async () => {
      const registry = await buildRegistry();
      const adminSkill = registry.findByName('admin-skill')!;
      const publicSkill = registry.findByName('public-skill')!;

      const check = assertSkillAuthorized(NO_ENGINE_SCOPE, adminSkill, VIEWER_AUTH);

      await expect(check).rejects.toBeInstanceOf(AuthorityDeniedError);
      await expect(check).rejects.toThrow(
        `Access denied to Skill "test-app:admin-skill": no authorities engine is configured (add 'authorities' to @FrontMcp())`,
      );
      await expect(assertSkillAuthorized(NO_ENGINE_SCOPE, publicSkill, VIEWER_AUTH)).resolves.toBeUndefined();
    });
  });

  describe('filterSkillsByAuthorities — discovery filtering', () => {
    it('hides gated skills from an unauthorized caller, keeps public ones', async () => {
      const registry = await buildRegistry();
      const scope = buildAuthoritiesScope();
      const all = registry.getSkills(true);

      const visible = await filterSkillsByAuthorities(scope, all, VIEWER_AUTH);
      const names = visible.map((s) => s.name);
      expect(names).toContain('public-skill');
      expect(names).not.toContain('admin-skill');
    });

    it('shows gated skills to an authorized caller', async () => {
      const registry = await buildRegistry();
      const scope = buildAuthoritiesScope();
      const all = registry.getSkills(true);

      const visible = await filterSkillsByAuthorities(scope, all, ADMIN_AUTH);
      const names = visible.map((s) => s.name);
      expect(names).toContain('public-skill');
      expect(names).toContain('admin-skill');
    });

    it('leaves out only the skill whose policy throws, and logs it (#1163)', async () => {
      const registry = await buildRegistry();
      const all = registry.getSkills(true);
      const scope = buildAuthoritiesScope();
      const warn = jest.fn();
      jest.spyOn(scope.authoritiesEngine, 'evaluate').mockRejectedValue(new Error('policy store down'));

      const visible = await filterSkillsByAuthorities({ ...scope, logger: { warn } }, all, ADMIN_AUTH);

      expect(visible.map((s) => s.name)).toEqual(['public-skill']);
      expect(warn).toHaveBeenCalledWith(
        'The authorities of "test-app:admin-skill" failed to answer, so it is left out of the list: policy store down',
      );
    });

    it('leaves out the skills that declare authorities while no engine is configured to check them', async () => {
      const registry = await buildRegistry();
      const all = registry.getSkills(true);

      const visible = await filterSkillsByAuthorities(NO_ENGINE_SCOPE, all, VIEWER_AUTH);
      expect(visible.map((s) => s.name)).toEqual(['public-skill']);
    });
  });

  describe('skillsServedTo', () => {
    const byArgument = { attributes: { conditions: [{ path: 'input.env', op: 'neq' as const, value: 'prod' }] } };
    const namesFor = async (authInfo: unknown, shownFor: 'list' | 'load') => {
      @Skill({ name: 'not-prod', description: 'By argument', instructions: 'Steps', authorities: byArgument })
      class ByArgumentSkill extends MockSkillContext {}
      const registry = await buildRegistry(ByArgumentSkill);
      const scope = { ...buildAuthoritiesScope(), skills: registry } as never;
      const served = await skillsServedTo(scope, registry.getSkills(true), authInfo, shownFor);
      return served.map(({ name }) => name);
    };

    it('lists what a call may still reach, and loads only the skills whose rule holds', async () => {
      expect(await namesFor(VIEWER_AUTH, 'list')).toEqual(['public-skill', 'not-prod']);
      expect(await namesFor(VIEWER_AUTH, 'load')).toEqual(['public-skill']);
      expect(await namesFor({ extra: ADMIN_AUTH }, 'load')).toEqual(['admin-skill', 'public-skill']);
      expect(await namesFor(undefined, 'load')).toEqual(['public-skill']);
    });

    it.each(['list', 'load'] as const)(
      'leaves out the skills of an app the token does not name (%s)',
      async (shownFor) => {
        const tokenFor = (authorized_apps: string[]) => ({ user: { sub: 'ada', authorized_apps } });

        expect(await namesFor(tokenFor(['test-app']), shownFor)).toContain('public-skill');
        expect(await namesFor(tokenFor(['other-app']), shownFor)).toEqual([]);
      },
    );
  });
});
