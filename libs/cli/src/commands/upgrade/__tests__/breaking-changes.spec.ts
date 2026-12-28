import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { AUTO_FIXES } from '../auto-fixes';
import {
  breakingChangesFile,
  CATALOG_FILES,
  entriesBetween,
  entryAnchor,
  entryLink,
  findCatalogFiles,
  loadBreakingChanges,
} from '../breaking-changes';
import { parseRange, parseVersion, UpgradeError } from '../versions';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

interface WorkspaceManifest {
  name: string;
  peerDependencies?: Record<string, string>;
}

/** The 2.0 entries an automatic fix covers, and the fix's id. */
const AUTO_FIXES_IN_TWO: Record<string, string> = {
  'BC2-043': 'serving-mode-hybrid',
  'BC2-044': 'esm-app-namespace',
  'BC2-052': 'vercel-kv-to-upstash',
  'BC2-053': 'removed-session-options',
  'BC2-055': 'orchestrated-auth-aliases',
  'BC2-056': 'plugin-tool-names',
  'BC2-157': 'reopen-ended-sessions',
  'BC2-180': 'provider-scope-context',
  'BC2-181': 'tool-hide-from-discovery',
  'BC2-182': 'availability-platform-os',
  'BC2-184': 'codecall-max-steps',
};

describe('breaking-changes catalog', () => {
  const entries = loadBreakingChanges(path.join(REPO_ROOT, 'breaking-changes.v1.json'));
  const entriesInTwo = loadBreakingChanges(path.join(REPO_ROOT, 'breaking-changes.v2.json'));

  it('is the repository root catalogs, 1.x then 2.x', () => {
    expect(findCatalogFiles()).toEqual([
      path.join(REPO_ROOT, 'breaking-changes.v1.json'),
      path.join(REPO_ROOT, 'breaking-changes.v2.json'),
    ]);
    expect(loadBreakingChanges().map((entry) => entry.id)).toEqual(
      [...entries, ...entriesInTwo].map((entry) => entry.id),
    );
    expect(entries.every((entry) => entry.id.startsWith('BC-'))).toBe(true);
    expect(entriesInTwo.every((entry) => entry.id.startsWith('BC2-'))).toBe(true);
  });

  it('ships both catalogs with the CLI package', () => {
    const project = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'libs/cli/project.json'), 'utf8'));
    const buildTsc = project.targets['build-tsc'];
    expect(buildTsc.options.assets).toEqual(expect.arrayContaining([...CATALOG_FILES]));
    expect(buildTsc.inputs).toEqual(expect.arrayContaining(CATALOG_FILES.map((file) => `{workspaceRoot}/${file}`)));
  });

  describe('in a published package', () => {
    let packageRoot: string;
    let upgradeDir: string;

    beforeEach(() => {
      packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-catalogs-'));
      upgradeDir = path.join(packageRoot, 'src', 'commands', 'upgrade');
      fs.mkdirSync(upgradeDir, { recursive: true });
    });

    afterEach(() => {
      fs.rmSync(packageRoot, { recursive: true, force: true });
    });

    it('finds both catalogs next to its package.json', () => {
      for (const file of CATALOG_FILES) fs.writeFileSync(path.join(packageRoot, file), '[]');

      expect(findCatalogFiles(upgradeDir)).toEqual(CATALOG_FILES.map((file) => path.join(packageRoot, file)));
    });

    it('fails with the name of a catalog the package lacks', () => {
      fs.writeFileSync(path.join(packageRoot, 'breaking-changes.v1.json'), '[]');

      expect(() => findCatalogFiles(upgradeDir)).toThrow(UpgradeError);
      expect(() => findCatalogFiles(upgradeDir)).toThrow(
        'breaking-changes.v2.json is missing from this frontmcp install.',
      );
    });
  });

  it('gives every entry the release it first shipped in', () => {
    for (const entry of entries) {
      expect({ id: entry.id, since: parseVersion(entry.since) ? 'version' : entry.since }).toEqual({
        id: entry.id,
        since: 'version',
      });
    }
  });

  it('gives each peer an entry raises a range frontmcp upgrade can move to', () => {
    const ranges = entriesInTwo.flatMap((entry) =>
      Object.entries(entry.peerRanges ?? {}).map(([name, range]) => ({ id: entry.id, name, range })),
    );
    expect(ranges.filter(({ range }) => !parseRange(range))).toEqual([]);
  });

  // An exact or `~` pin is raised to the version a range starts at, so each package has to accept that very version.
  it('starts each of these ranges at a version every package of this repository takes as its peer', () => {
    const { satisfies } = jest.requireActual<{ satisfies(version: string, range: string): boolean }>('semver');
    const manifests = ['libs', 'plugins', 'adapters'].flatMap((folder) =>
      fs
        .readdirSync(path.join(REPO_ROOT, folder))
        .map((name) => path.join(REPO_ROOT, folder, name, 'package.json'))
        .filter((file) => fs.existsSync(file))
        .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')) as WorkspaceManifest),
    );
    const compared = entriesInTwo.flatMap((entry) =>
      Object.entries(entry.peerRanges ?? {}).flatMap(([name, range]) =>
        manifests.flatMap((manifest) => {
          const peer = manifest.peerDependencies?.[name];
          const version = parseRange(range)?.version ?? '';
          return peer
            ? [
                {
                  text: `${entry.id} ${name}@${version}: ${manifest.name} takes ${peer}`,
                  fits: satisfies(version, peer),
                },
              ]
            : [];
        }),
      ),
    );

    expect(compared.map(({ text }) => text)).toContainEqual(
      expect.stringMatching(/^BC2-195 ioredis@.*@frontmcp\/sdk /),
    );
    expect(compared.filter(({ fits }) => !fits).map(({ text }) => text)).toEqual([]);
  });

  it('names only automatic fixes the CLI has, each for one entry', () => {
    const named = [...entries, ...entriesInTwo].flatMap((entry) => (entry.autoFix ? [entry.autoFix] : []));
    expect([...named].sort()).toEqual(AUTO_FIXES.map((autoFix) => autoFix.id).sort());
  });

  it.each([
    ['BREAKING_CHANGES.v1.md', entries],
    ['BREAKING_CHANGES.v2.md', entriesInTwo],
  ])('says in %s which entries an automatic fix covers', (markdownFile, catalog) => {
    const markdown = fs.readFileSync(path.join(REPO_ROOT, markdownFile), 'utf8');
    const sections = markdown.split(/^## /m).slice(1);
    expect(sections.map((section) => section.slice(0, section.indexOf(':')))).toEqual(catalog.map((entry) => entry.id));
    sections.forEach((section, index) => {
      const expected = catalog[index].autoFix ? 'yes (`frontmcp upgrade`)' : 'no';
      expect(`${catalog[index].id} ${/\*\*Automatic fix:\*\* (.*)/.exec(section)?.[1]}`).toBe(
        `${catalog[index].id} ${expected}`,
      );
    });
  });

  it('plans every 2.0 entry for 2.0.0, with an automatic fix only where one is listed', () => {
    expect(entriesInTwo.map((entry) => `${entry.id} ${entry.since} ${entry.autoFix ?? 'by hand'}`)).toEqual(
      entriesInTwo.map((entry) => `${entry.id} 2.0.0 ${AUTO_FIXES_IN_TWO[entry.id] ?? 'by hand'}`),
    );
  });

  it('marks the same 2.0 entries planned in both files, with no code yet', () => {
    const markdown = fs.readFileSync(path.join(REPO_ROOT, 'BREAKING_CHANGES.v2.md'), 'utf8');
    const sections = markdown.split(/^## /m).slice(1);
    expect(
      sections.map((section) => `${section.slice(0, section.indexOf(':'))} ${/\*\*Status:\*\* planned/.test(section)}`),
    ).toEqual(entriesInTwo.map((entry) => `${entry.id} ${entry.status === 'planned'}`));
    for (const entry of entriesInTwo.filter((planned) => planned.status === 'planned')) {
      expect({ id: entry.id, old: entry.old, new: entry.new }).toEqual({ id: entry.id, old: '', new: '' });
    }
  });

  it('points each 2.0 notice of the SDK and auth at an entry of BREAKING_CHANGES.v2.md', () => {
    const anchors = new Set(entriesInTwo.map(entryAnchor));
    const noticeFiles = [
      'libs/sdk/src/scope/future-flags.check.ts',
      'libs/sdk/src/auth/vault/auth-providers.providers.ts',
      'libs/sdk/src/common/metadata/ui-serving-mode.ts',
      'libs/sdk/src/tool/flows/call-tool.flow.ts',
    ];
    const linked = noticeFiles.flatMap((file) =>
      [...fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').matchAll(/#(bc2-[\w-]+)/g)].map((match) => match[1]),
    );
    expect(linked.length).toBeGreaterThanOrEqual(4);
    expect(linked.filter((anchor) => !anchors.has(anchor))).toEqual([]);
  });

  it('selects the entries after the current version, up to and including the target', () => {
    const ids = entriesBetween(entries, '1.13.2', '1.14.0').map((entry) => entry.id);
    expect(ids[0]).toBe('BC-058');
    expect(ids[ids.length - 1]).toBe('BC-084');
    expect(entriesBetween(entries, '1.14.0', '1.14.0')).toEqual([]);
    expect(entriesBetween(entries, '1.14.0-rc.2', '1.14.0').length).toBe(ids.length);
    expect(entriesBetween(entries, '1.13.2', '1.14.0-rc.1').length).toBe(ids.length);
    const fromDashboardToken = entriesBetween(entries, '1.8.2', '1.14.0').map((entry) => entry.id);
    expect(fromDashboardToken).toContain('BC-085');
    expect(fromDashboardToken).not.toContain('BC-036');
    expect(entriesBetween(entries, '1.14.0', '1.15.0').map((entry) => entry.id)).toEqual([
      'BC-086',
      'BC-087',
      'BC-088',
      'BC-089',
      'BC-090',
      'BC-091',
    ]);
    expect(entriesBetween(entries, '1.15.0', '1.15.9')).toEqual([]);
    expect(entriesBetween(entries, '1.15.9', '1.15.10').map((entry) => entry.id)).toEqual([
      'BC-092',
      'BC-093',
      'BC-094',
      'BC-095',
      'BC-096',
      'BC-097',
      'BC-098',
      'BC-099',
    ]);
    expect(entriesBetween(entries, '1.15.11', '1.15.12').map((entry) => entry.id)).toEqual(['BC-100']);
  });

  it('links each entry to the anchor GitHub gives its heading', () => {
    expect(entryAnchor({ id: 'BC-061', title: '1.14: DirectMcpServer.scope is required on the type' })).toBe(
      'bc-061-114-directmcpserverscope-is-required-on-the-type',
    );
    expect(entryAnchor({ id: 'BC-050', title: '`invoke_<agent>` runs the `agents:call-agent` flow' })).toBe(
      'bc-050-invoke_agent-runs-the-agentscall-agent-flow',
    );
    expect(entryLink({ id: 'BC-001', title: 'Remove @frontmcp/plugins meta-package' })).toBe(
      'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v1.md#bc-001-remove-frontmcpplugins-meta-package',
    );
    expect(entryLink({ id: 'BC2-043', title: "servingMode 'hybrid' is removed" })).toBe(
      'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed',
    );
  });

  it.each([
    ['BREAKING_CHANGES.v1.md', entries],
    ['BREAKING_CHANGES.v2.md', entriesInTwo],
  ])('links every entry of %s to its own heading in that file', (markdownFile, catalog) => {
    const markdown = fs.readFileSync(path.join(REPO_ROOT, markdownFile), 'utf8');
    const headingAnchors = [...markdown.matchAll(/^## (BC\d*-\d+): (.+)$/gm)].map(([, id, title]) =>
      entryAnchor({ id, title }),
    );
    for (const entry of catalog) {
      expect(breakingChangesFile(entry)).toBe(markdownFile);
      const [url, anchor] = entryLink(entry).split('#');
      expect(url).toBe(`https://github.com/agentfront/frontmcp/blob/main/${markdownFile}`);
      expect({ id: entry.id, linked: headingAnchors.includes(anchor) }).toEqual({ id: entry.id, linked: true });
    }
  });

  describe('across majors', () => {
    const catalog = loadBreakingChanges();
    const twoIds = entriesInTwo.map((entry) => entry.id);

    it('gives a 1.x project moving to 2.0 the 1.x entries it crosses, then every 2.0 entry', () => {
      const ids = entriesBetween(catalog, '1.13.2', '2.0.0').map((entry) => entry.id);
      const oneIds = entriesBetween(entries, '1.13.2', '1.15.12').map((entry) => entry.id);

      expect(oneIds.length).toBeGreaterThan(0);
      expect(ids).toEqual([...oneIds, ...twoIds]);
      expect(entriesBetween(catalog, '1.15.2', '2.0.0').map((entry) => entry.id)).toEqual([
        'BC-092',
        'BC-093',
        'BC-094',
        'BC-095',
        'BC-096',
        'BC-097',
        'BC-098',
        'BC-099',
        'BC-100',
        ...twoIds,
      ]);
      expect(entriesBetween(catalog, '1.15.12', '2.0.0').map((entry) => entry.id)).toEqual(twoIds);
      expect(entriesBetween(catalog, '1.15.12', '2.0.0-rc.1').map((entry) => entry.id)).toEqual(twoIds);
    });

    it('gives a project on a 2.0.0 pre-release the 2.0 entries only, and one on 2.0.0 or later none of them', () => {
      expect(entriesBetween(catalog, '2.0.0-rc.1', '2.0.0').map((entry) => entry.id)).toEqual(twoIds);
      expect(entriesBetween(catalog, '2.0.0', '2.0.1')).toEqual([]);
      expect(entriesBetween(catalog, '2.0.0', '2.1.0')).toEqual([]);
    });
  });
});
