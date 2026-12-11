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
}

const entry = (app: string, name: string, hidden = false): FakeEntry => ({ name, fullName: `${app}.${name}`, hidden });

/** A scope whose registries hold `tools` and `prompts` (hidden ones only when asked for), and remote apps' entries. */
function fakeScope(
  tools: FakeEntry[],
  prompts: FakeEntry[] = [],
  remote: { tools?: FakeEntry[]; prompts?: FakeEntry[] } = {},
) {
  const registryOf =
    (all: () => FakeEntry[]) =>
    (includeHidden = false) =>
      all().filter((one) => includeHidden || !one.hidden);
  const warn = jest.fn();
  const remoteApp = {
    isRemote: true,
    tools: { getTools: registryOf(() => remote.tools ?? []) },
    prompts: { getPrompts: registryOf(() => remote.prompts ?? []) },
  };
  const localApp = { isRemote: false, tools: { getTools: () => [entry('local', 'search')] } };
  const scope = {
    logger: { warn },
    tools: { getTools: registryOf(() => tools) },
    prompts: { getPrompts: registryOf(() => prompts) },
    providers: { getRegistries: () => [{ getApps: () => [localApp, remoteApp] }] },
    publicAccessGuard: undefined,
  };
  return { scope: scope as unknown as PublicAccessScope, warn, tools, prompts };
}

const access = (config: Partial<PublicAccessConfig>) => config as PublicAccessConfig;

describe('isPubliclyListed', () => {
  const never = () => {
    throw new Error('read the scope names for a list that does not need them');
  };

  it("allows every entry for 'all' and for a kind left out, without reading the scope's names", () => {
    expect(isPubliclyListed(access({ tools: 'all' }), 'tools', entry('desk', 'search'), never)).toBe(true);
    expect(isPubliclyListed(access({ prompts: [] }), 'tools', entry('desk', 'search'), never)).toBe(true);
  });

  it('allows no entry for an empty list', () => {
    expect(isPubliclyListed(access({ tools: [] }), 'tools', entry('desk', 'search'), () => false)).toBe(false);
  });

  it('allows an entry by its full name, whether or not its bare name is shared', () => {
    expect(isPubliclyListed(access({ tools: ['desk.search'] }), 'tools', entry('desk', 'search'), () => true)).toBe(
      true,
    );
    expect(isPubliclyListed(access({ tools: ['desk.search'] }), 'tools', entry('billing', 'search'), () => true)).toBe(
      false,
    );
  });

  it('allows an entry by its bare name only when no other app has that name', () => {
    expect(isPubliclyListed(access({ tools: ['search'] }), 'tools', entry('desk', 'search'), () => false)).toBe(true);
    expect(isPubliclyListed(access({ tools: ['search'] }), 'tools', entry('desk', 'search'), () => true)).toBe(false);
  });

  it('does not ask about a bare name the list does not hold', () => {
    expect(isPubliclyListed(access({ tools: ['other'] }), 'tools', entry('desk', 'search'), never)).toBe(false);
  });
});

describe('publicAccessMatcher', () => {
  it('allows the entry of a bare name one app has', () => {
    const { scope, warn } = fakeScope([entry('desk', 'search'), entry('billing', 'charge')]);
    const isListed = publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools');

    expect(isListed(entry('desk', 'search'))).toBe(true);
    expect(isListed(entry('billing', 'charge'))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('allows neither entry of a bare name two apps have, and each by its full name', () => {
    const { scope } = fakeScope([entry('desk', 'search'), entry('billing', 'search')]);
    const bare = publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools');
    const qualified = publicAccessMatcher(scope, access({ tools: ['desk.search'] }), 'tools');

    expect(bare(entry('desk', 'search'))).toBe(false);
    expect(bare(entry('billing', 'search'))).toBe(false);
    expect(qualified(entry('desk', 'search'))).toBe(true);
    expect(qualified(entry('billing', 'search'))).toBe(false);
  });

  it('counts a hidden entry of another app', () => {
    const { scope } = fakeScope([entry('desk', 'search'), entry('billing', 'search', true)]);

    expect(publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools')(entry('desk', 'search'))).toBe(false);
  });

  it("counts a remote app's entry that is not in the scope's registry", () => {
    const { scope } = fakeScope([entry('desk', 'search')], [], { tools: [entry('crm', 'search', true)] });

    expect(publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools')(entry('desk', 'search'))).toBe(false);
  });

  it('counts one entry the scope and a remote app both hold once', () => {
    const shared = entry('crm', 'search');
    const { scope } = fakeScope([shared], [], { tools: [shared] });

    expect(publicAccessMatcher(scope, access({ tools: ['search'] }), 'tools')(shared)).toBe(true);
  });

  it('reads the entries the scope has when it is made, so one added later counts', () => {
    const { scope, tools } = fakeScope([entry('desk', 'search')]);
    const config = access({ tools: ['search'] });

    expect(publicAccessMatcher(scope, config, 'tools')(entry('desk', 'search'))).toBe(true);
    tools.push(entry('billing', 'search'));
    expect(publicAccessMatcher(scope, config, 'tools')(entry('desk', 'search'))).toBe(false);
  });

  it('counts prompts apart from tools', () => {
    const { scope } = fakeScope(
      [entry('desk', 'summarize'), entry('billing', 'summarize')],
      [entry('desk', 'summarize'), entry('billing', 'other')],
    );

    expect(publicAccessMatcher(scope, access({ prompts: ['summarize'] }), 'prompts')(entry('desk', 'summarize'))).toBe(
      true,
    );
    expect(publicAccessMatcher(scope, access({ tools: ['summarize'] }), 'tools')(entry('desk', 'summarize'))).toBe(
      false,
    );
  });

  it('warns once about a shared bare name the list holds, naming the full names to list', () => {
    const { scope, warn } = fakeScope([entry('desk', 'search'), entry('billing', 'search')]);
    const config = access({ tools: ['search'] });

    publicAccessMatcher(scope, config, 'tools')(entry('desk', 'search'));
    publicAccessMatcher(scope, config, 'tools')(entry('billing', 'search'));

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

  it('counts resources and templates together, and matches by full name or URI', () => {
    const { scope, warn } = resourceScope([readme('desk', 'docs://readme')], [ticket('desk', 'tickets://{id}')]);
    const shared = resourceScope([readme('desk', 'docs://readme'), readme('wiki', 'wiki://readme')], []);
    const nameShared = (names: string[]) =>
      publicAccessMatcher(shared.scope, access({ resources: names }), 'resources');

    expect(
      publicAccessMatcher(
        scope,
        access({ resources: ['readme'] }),
        'resources',
      )(publicResourceEntry(readme('desk', 'docs://readme'))),
    ).toBe(true);
    expect(nameShared(['readme'])(publicResourceEntry(readme('desk', 'docs://readme')))).toBe(false);
    expect(nameShared(['desk.readme'])(publicResourceEntry(readme('desk', 'docs://readme')))).toBe(true);
    expect(nameShared(['wiki://readme'])(publicResourceEntry(readme('wiki', 'wiki://readme')))).toBe(true);
    expect(nameShared(['wiki://readme'])(publicResourceEntry(readme('desk', 'docs://readme')))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(shared.warn).toHaveBeenCalledTimes(1);
    expect(shared.warn.mock.calls[0][0]).toContain('publicAccess.resources lists "readme"');
  });

  it('counts a template that shares a name with a resource of another app', () => {
    const { scope } = resourceScope(
      [readme('desk', 'docs://readme')],
      [{ ...ticket('wiki', 'x://{id}'), name: 'readme' }],
    );

    expect(
      publicAccessMatcher(
        scope,
        access({ resources: ['readme'] }),
        'resources',
      )(publicResourceEntry(readme('desk', 'docs://readme'))),
    ).toBe(false);
  });
});

describe('warnSharedPublicAccessNames', () => {
  it('warns once per bare name the lists hold that more than one app has', () => {
    const { scope, warn } = fakeScope(
      [entry('desk', 'search'), entry('billing', 'search'), entry('desk', 'charge')],
      [entry('desk', 'summarize'), entry('billing', 'summarize')],
    );
    const config = access({ tools: ['search', 'charge', 'desk.search'], prompts: ['summarize'] });

    warnSharedPublicAccessNames(scope, config);
    warnSharedPublicAccessNames(scope, config);
    publicAccessMatcher(scope, config, 'tools')(entry('desk', 'search'));

    expect(warn.mock.calls.map(([message]) => (message as string).split(',')[0])).toEqual([
      'publicAccess.tools lists "search"',
      'publicAccess.prompts lists "summarize"',
    ]);
  });

  it("warns about nothing for 'all', a left-out list, or no publicAccess", () => {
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
