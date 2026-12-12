/**
 * `publicAccess` lists an entry by its app-qualified name, or by its bare name when only one app's entry of that
 * kind has it. A bare name more than one app has matches none of them, and is warned about once.
 */
import type { PublicAccessConfig } from '@frontmcp/auth';

import { PublicAccessDeniedError } from '../../errors';
import {
  enforcePublicAccess,
  isPubliclyListed,
  publicAccessMatcher,
  publicResourceEntry,
  warnSharedPublicAccessNames,
  type PublicAccessScope,
} from '../public-access.utils';

interface FakeEntry {
  name: string;
  fullName: string;
  hidden?: boolean;
  owner?: { ref: unknown };
}

const entry = (app: string, name: string, hidden = false): FakeEntry => ({ name, fullName: `${app}.${name}`, hidden });

/** A scope whose registries hold `tools` and `prompts` (hidden ones only when asked for), and remote apps' entries. */
function fakeScope(
  tools: FakeEntry[],
  prompts: FakeEntry[] = [],
  remote: { tools?: FakeEntry[]; prompts?: FakeEntry[]; loadsLater?: boolean; loadFails?: boolean } = {},
) {
  const registryOf =
    (all: () => FakeEntry[]) =>
    (includeHidden = false) =>
      all().filter((one) => includeHidden || !one.hidden);
  const warn = jest.fn();
  let remoteLoaded = !remote.loadsLater;
  const remoteApp = {
    isRemote: true,
    tools: { getTools: registryOf(() => (remoteLoaded ? (remote.tools ?? []) : [])) },
    prompts: { getPrompts: registryOf(() => (remoteLoaded ? (remote.prompts ?? []) : [])) },
    metadata: { name: 'crm-us', namespace: 'crm' },
    getCapabilitiesLoaded: () => remoteLoaded,
    ensureCapabilitiesLoaded: jest.fn(async () => {
      if (remote.loadFails) throw new Error('unreachable');
      remoteLoaded = true;
    }),
  };
  const localApp = { isRemote: false, tools: { getTools: () => [entry('local', 'search')] } };
  const scope = {
    logger: { warn },
    tools: { getTools: registryOf(() => tools) },
    prompts: { getPrompts: registryOf(() => prompts) },
    providers: { getRegistries: () => [{ getApps: () => [localApp, remoteApp] }] },
    publicAccessGuard: undefined,
  };
  return { scope: scope as unknown as PublicAccessScope, warn, tools, prompts, remoteApp };
}

const access = (config: Partial<PublicAccessConfig>) => config as PublicAccessConfig;

describe('isPubliclyListed', () => {
  const never = () => {
    throw new Error('read the scope names for a list that does not need them');
  };

  it("allows every entry for 'all' and for a kind left out, without reading the scope's names", async () => {
    expect(isPubliclyListed(access({ tools: 'all' }), 'tools', entry('desk', 'search'), never)).toBe(true);
    expect(isPubliclyListed(access({ prompts: [] }), 'tools', entry('desk', 'search'), never)).toBe(true);
  });

  it('allows no entry for an empty list', async () => {
    expect(isPubliclyListed(access({ tools: [] }), 'tools', entry('desk', 'search'), () => false)).toBe(false);
  });

  it('allows an entry by its full name, whether or not its bare name is shared', () => {
    const bareShared = (_: string, as: 'name' | 'fullName') => as === 'name';
    expect(isPubliclyListed(access({ tools: ['desk.search'] }), 'tools', entry('desk', 'search'), bareShared)).toBe(
      true,
    );
    expect(isPubliclyListed(access({ tools: ['desk.search'] }), 'tools', entry('billing', 'search'), bareShared)).toBe(
      false,
    );
  });

  it('allows no entry by a full name more than one app has', () => {
    const fullShared = (_: string, as: 'name' | 'fullName') => as === 'fullName';
    expect(isPubliclyListed(access({ tools: ['desk.search'] }), 'tools', entry('desk', 'search'), fullShared)).toBe(
      false,
    );
  });

  it('allows an entry by its bare name only when no other app has that name', async () => {
    expect(isPubliclyListed(access({ tools: ['search'] }), 'tools', entry('desk', 'search'), () => false)).toBe(true);
    expect(isPubliclyListed(access({ tools: ['search'] }), 'tools', entry('desk', 'search'), () => true)).toBe(false);
  });

  it('does not ask about a bare name the list does not hold', async () => {
    expect(isPubliclyListed(access({ tools: ['other'] }), 'tools', entry('desk', 'search'), never)).toBe(false);
  });
});

describe('publicAccessMatcher', () => {
  it('allows the entry of a bare name one app has', async () => {
    const { scope, warn } = fakeScope([entry('desk', 'search'), entry('billing', 'charge')]);
    const isListed = await publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools');

    expect(isListed(entry('desk', 'search'))).toBe(true);
    expect(isListed(entry('billing', 'charge'))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('allows neither entry of a bare name two apps have, and each by its full name', async () => {
    const { scope } = fakeScope([entry('desk', 'search'), entry('billing', 'search')]);
    const bare = await publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools');
    const qualified = await publicAccessMatcher(scope, access({ tools: ['desk.search'] }), 'tools');

    expect(bare(entry('desk', 'search'))).toBe(false);
    expect(bare(entry('billing', 'search'))).toBe(false);
    expect(qualified(entry('desk', 'search'))).toBe(true);
    expect(qualified(entry('billing', 'search'))).toBe(false);
  });

  it('counts a hidden entry of another app', async () => {
    const { scope } = fakeScope([entry('desk', 'search'), entry('billing', 'search', true)]);

    expect((await publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools'))(entry('desk', 'search'))).toBe(
      false,
    );
  });

  it("counts a remote app's entry that is not in the scope's registry", async () => {
    const { scope } = fakeScope([entry('desk', 'search')], [], { tools: [entry('crm', 'search', true)] });

    expect((await publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools'))(entry('desk', 'search'))).toBe(
      false,
    );
  });

  it("loads a remote app's entries before deciding on a bare name", async () => {
    const { scope, remoteApp } = fakeScope([entry('desk', 'search')], [entry('desk', 'summarize')], {
      tools: [entry('crm', 'search')],
      prompts: [entry('crm', 'summarize')],
      loadsLater: true,
    });

    const tools = await publicAccessMatcher(scope, access({ tools: ['search', 'crm.search'] }), 'tools');
    const prompts = await publicAccessMatcher(scope, access({ prompts: ['summarize'] }), 'prompts');

    expect(remoteApp.ensureCapabilitiesLoaded).toHaveBeenCalled();
    expect(tools(entry('desk', 'search'))).toBe(false);
    expect(tools(entry('crm', 'search'))).toBe(true);
    expect(prompts(entry('desk', 'summarize'))).toBe(false);
  });

  it('counts a bare name in the namespace of a remote app that did not load as shared', async () => {
    const { scope, warn } = fakeScope([entry('crm-eu', 'crm.search'), entry('desk', 'search')], [], {
      tools: [entry('crm-us', 'crm.search')],
      loadsLater: true,
      loadFails: true,
    });

    const isListed = await publicAccessMatcher(
      scope,
      access({ tools: ['crm.search', 'search', 'crm-eu.crm.search'] }),
      'tools',
    );

    expect(isListed({ ...entry('crm-eu', 'crm.search'), fullName: undefined })).toBe(false);
    expect(isListed(entry('crm-eu', 'crm.search'))).toBe(true);
    expect(isListed(entry('desk', 'search'))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('counts two registrations of one owner with one full name apart, and refuses that full name', async () => {
    const pluginClass = Symbol('ops-plugin');
    const euSearch = { ...entry('crm', 'crm.search'), owner: { ref: pluginClass } };
    const usSearch = { ...entry('crm', 'crm.search'), owner: { ref: pluginClass } };
    const { scope, warn } = fakeScope([euSearch, usSearch]);

    const isListed = await publicAccessMatcher(scope, access({ tools: ['crm.search', 'crm.crm.search'] }), 'tools');

    expect(isListed({ ...euSearch, fullName: undefined })).toBe(false);
    expect(isListed(euSearch)).toBe(false);
    expect(warn.mock.calls.map(([message]) => message as string)).toEqual([
      expect.stringContaining(
        'lists "crm.search", which more than one app\'s entry has, and no full name tells them apart',
      ),
      expect.stringContaining(
        'lists "crm.crm.search", which more than one app\'s entry has, and no full name tells them apart',
      ),
    ]);
  });

  it("does not load remote apps for 'all'", async () => {
    const { scope, remoteApp } = fakeScope([entry('desk', 'search')], [], { loadsLater: true });

    expect((await publicAccessMatcher(scope, access({ tools: 'all' }), 'tools'))(entry('desk', 'search'))).toBe(true);
    expect(remoteApp.ensureCapabilitiesLoaded).not.toHaveBeenCalled();
  });

  it('counts one entry the scope and a remote app both hold once', async () => {
    const shared = entry('crm', 'search');
    const { scope } = fakeScope([shared], [], { tools: [shared] });

    expect((await publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools'))(shared)).toBe(true);
  });

  it('reads the entries the scope has when it is made, so one added later counts', async () => {
    const { scope, tools } = fakeScope([entry('desk', 'search')]);
    const config = access({ tools: ['search'] });

    expect((await publicAccessMatcher(scope, config, 'tools'))(entry('desk', 'search'))).toBe(true);
    tools.push(entry('billing', 'search'));
    expect((await publicAccessMatcher(scope, config, 'tools'))(entry('desk', 'search'))).toBe(false);
  });

  it('counts prompts apart from tools', async () => {
    const { scope } = fakeScope(
      [entry('desk', 'summarize'), entry('billing', 'summarize')],
      [entry('desk', 'summarize'), entry('billing', 'other')],
    );

    expect(
      (await publicAccessMatcher(scope, access({ prompts: ['summarize'] }), 'prompts'))(entry('desk', 'summarize')),
    ).toBe(true);
    expect(
      (await publicAccessMatcher(scope, access({ tools: ['summarize'] }), 'tools'))(entry('desk', 'summarize')),
    ).toBe(false);
  });

  it('warns once about a shared bare name the list holds, naming the full names to list', async () => {
    const { scope, warn } = fakeScope([entry('desk', 'search'), entry('billing', 'search')]);
    const config = access({ tools: ['search'] });

    (await publicAccessMatcher(scope, config, 'tools'))(entry('desk', 'search'));
    (await publicAccessMatcher(scope, config, 'tools'))(entry('billing', 'search'));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('publicAccess.tools lists "search"');
    expect(warn.mock.calls[0][0]).toContain('"billing.search", "desk.search"');
  });
});

describe('publicAccessMatcher for resources', () => {
  const readme = (app: string, uri: string) => ({ name: 'readme', fullName: `${app}.readme`, uri, isTemplate: false });
  const ticket = (app: string, uriTemplate: string) => ({
    name: 'ticket',
    fullName: `${app}.ticket`,
    uriTemplate,
    isTemplate: true,
  });

  function resourceScope(resources: object[], templates: object[]) {
    const warn = jest.fn();
    const scope = {
      logger: { warn },
      resources: { getResources: () => resources, getResourceTemplates: () => templates },
    } as unknown as PublicAccessScope;
    return { scope, warn };
  }

  it('counts resources and templates together, and matches by full name or URI', async () => {
    const { scope, warn } = resourceScope([readme('desk', 'docs://readme')], [ticket('desk', 'tickets://{id}')]);
    const shared = resourceScope([readme('desk', 'docs://readme'), readme('wiki', 'wiki://readme')], []);
    const nameShared = (names: string[]) =>
      publicAccessMatcher(shared.scope, access({ resources: names }), 'resources');

    expect(
      (await publicAccessMatcher(scope, access({ resources: ['readme'] }), 'resources'))(
        publicResourceEntry(readme('desk', 'docs://readme')),
      ),
    ).toBe(true);
    expect((await nameShared(['readme']))(publicResourceEntry(readme('desk', 'docs://readme')))).toBe(false);
    expect((await nameShared(['desk.readme']))(publicResourceEntry(readme('desk', 'docs://readme')))).toBe(true);
    expect((await nameShared(['wiki://readme']))(publicResourceEntry(readme('wiki', 'wiki://readme')))).toBe(true);
    expect((await nameShared(['wiki://readme']))(publicResourceEntry(readme('desk', 'docs://readme')))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(shared.warn).toHaveBeenCalledTimes(1);
    expect(shared.warn.mock.calls[0][0]).toContain('publicAccess.resources lists "readme"');
  });

  it('counts a template that shares a name with a resource of another app', async () => {
    const { scope } = resourceScope(
      [readme('desk', 'docs://readme')],
      [{ ...ticket('wiki', 'x://{id}'), name: 'readme' }],
    );

    expect(
      (await publicAccessMatcher(scope, access({ resources: ['readme'] }), 'resources'))(
        publicResourceEntry(readme('desk', 'docs://readme')),
      ),
    ).toBe(false);
  });
});

describe('warnSharedPublicAccessNames', () => {
  it('warns once per bare name the lists hold that more than one app has', async () => {
    const { scope, warn } = fakeScope(
      [entry('desk', 'search'), entry('billing', 'search'), entry('desk', 'charge')],
      [entry('desk', 'summarize'), entry('billing', 'summarize')],
    );
    const config = access({ tools: ['search', 'charge', 'desk.search'], prompts: ['summarize'] });

    warnSharedPublicAccessNames(scope, config);
    warnSharedPublicAccessNames(scope, config);
    (await publicAccessMatcher(scope, config, 'tools'))(entry('desk', 'search'));

    expect(warn.mock.calls.map(([message]) => (message as string).split(',')[0])).toEqual([
      'publicAccess.tools lists "search"',
      'publicAccess.prompts lists "summarize"',
    ]);
  });

  it("warns about nothing for 'all', a left-out list, or no publicAccess", async () => {
    const { scope, warn } = fakeScope([entry('desk', 'search'), entry('billing', 'search')]);

    warnSharedPublicAccessNames(scope, access({ tools: 'all' }));
    warnSharedPublicAccessNames(scope, access({}));
    warnSharedPublicAccessNames(scope, undefined);

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('enforcePublicAccess', () => {
  it('refuses an entry of a shared bare name, by its full name', async () => {
    const { scope } = fakeScope([entry('desk', 'search'), entry('billing', 'search')]);

    const refused = enforcePublicAccess(
      access({ tools: ['search'] }),
      { kind: 'tool', ...entry('billing', 'search') },
      scope as PublicAccessScope & { publicAccessGuard: undefined },
      undefined,
    );

    await expect(refused).rejects.toBeInstanceOf(PublicAccessDeniedError);
    await expect(refused).rejects.toThrow('billing.search');
  });

  it('lets in an entry listed by its full name, and a prompt of a bare name one app has', async () => {
    const { scope } = fakeScope(
      [entry('desk', 'search'), entry('billing', 'search')],
      [entry('desk', 'summarize'), entry('billing', 'other')],
    );
    const config = access({ tools: ['billing.search'], prompts: ['summarize'] });
    const guarded = scope as PublicAccessScope & { publicAccessGuard: undefined };

    await expect(
      enforcePublicAccess(config, { kind: 'tool', ...entry('billing', 'search') }, guarded, undefined),
    ).resolves.toBeUndefined();
    await expect(
      enforcePublicAccess(config, { kind: 'prompt', ...entry('desk', 'summarize') }, guarded, undefined),
    ).resolves.toBeUndefined();
  });
});
