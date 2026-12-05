import * as fs from 'fs';
import * as path from 'path';

import { AUTO_FIXES } from '../auto-fixes';
import { entriesBetween, entryAnchor, entryLink, findCatalogFile, loadBreakingChanges } from '../breaking-changes';
import { parseVersion } from '../versions';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

/** The 2.0 entries an automatic fix covers, and the fix's id. */
const AUTO_FIXES_IN_TWO: Record<string, string> = {
  'BC2-043': 'serving-mode-hybrid',
  'BC2-044': 'esm-app-namespace',
  'BC2-056': 'plugin-tool-names',
};

describe('breaking-changes catalog', () => {
  const entries = loadBreakingChanges();
  const entriesInTwo = loadBreakingChanges(path.join(REPO_ROOT, 'breaking-changes.v2.json'));

  it('is the repository root catalog', () => {
    expect(findCatalogFile()).toBe(path.join(REPO_ROOT, 'breaking-changes.v1.json'));
  });

  it('gives every entry the release it first shipped in', () => {
    for (const entry of entries) {
      expect({ id: entry.id, since: parseVersion(entry.since) ? 'version' : entry.since }).toEqual({
        id: entry.id,
        since: 'version',
      });
    }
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
      'libs/sdk/src/server/adapters/host-notices.ts',
      'libs/auth/src/session/utils/reserved-claims.ts',
      'libs/sdk/src/skill/sep-2640/sep-2640.deprecations.ts',
      'libs/sdk/src/auth/vault/auth-providers.providers.ts',
      'libs/guard/src/manager/guard.factory.ts',
      'libs/sdk/src/common/metadata/ui-serving-mode.ts',
    ];
    const linked = noticeFiles.flatMap((file) =>
      [...fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').matchAll(/#(bc2-[\w-]+)/g)].map((match) => match[1]),
    );
    expect(linked.length).toBeGreaterThanOrEqual(5);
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
  });
});
