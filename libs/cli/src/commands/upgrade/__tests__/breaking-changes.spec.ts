import * as fs from 'fs';
import * as path from 'path';

import { AUTO_FIXES } from '../auto-fixes';
import { entriesBetween, entryAnchor, entryLink, findCatalogFile, loadBreakingChanges } from '../breaking-changes';
import { parseVersion } from '../versions';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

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
    const named = entries.flatMap((entry) => (entry.autoFix ? [entry.autoFix] : []));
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

  it('plans every 2.0 entry for 2.0.0, with no automatic fix yet', () => {
    expect(entriesInTwo.map((entry) => `${entry.id} ${entry.since} ${entry.autoFix ?? 'by hand'}`)).toEqual(
      entriesInTwo.map((entry) => `${entry.id} 2.0.0 by hand`),
    );
  });

  it('points each 2.0 notice of the SDK and auth at an entry of BREAKING_CHANGES.v2.md', () => {
    const anchors = new Set(entriesInTwo.map(entryAnchor));
    const noticeFiles = [
      'libs/sdk/src/server/adapters/host-notices.ts',
      'libs/auth/src/session/utils/reserved-claims.ts',
      'libs/sdk/src/skill/sep-2640/sep-2640.deprecations.ts',
      'libs/sdk/src/auth/vault/auth-providers.providers.ts',
      'libs/guard/src/manager/guard.factory.ts',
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
    expect(entriesBetween(entries, '1.15.12', '1.15.13').map((entry) => entry.id)).toEqual(['BC-101']);
    expect(entriesBetween(entries, '1.15.13', '1.15.14').map((entry) => entry.id)).toEqual([
      'BC-102',
      'BC-103',
      'BC-104',
      'BC-105',
      'BC-106',
      'BC-107',
      'BC-108',
      'BC-109',
      'BC-110',
      'BC-111',
      'BC-112',
      'BC-113',
      'BC-114',
      'BC-115',
      'BC-116',
      'BC-117',
      'BC-118',
      'BC-119',
      'BC-120',
      'BC-121',
      'BC-122',
      'BC-123',
      'BC-124',
      'BC-125',
      'BC-126',
      'BC-127',
      'BC-128',
      'BC-129',
      'BC-130',
      'BC-131',
      'BC-132',
      'BC-133',
      'BC-134',
      'BC-135',
      'BC-136',
      'BC-137',
      'BC-138',
      'BC-139',
      'BC-140',
      'BC-141',
      'BC-142',
      'BC-143',
      'BC-144',
      'BC-145',
      'BC-146',
      'BC-147',
      'BC-148',
      'BC-149',
      'BC-150',
      'BC-151',
      'BC-152',
      'BC-153',
      'BC-154',
      'BC-155',
      'BC-156',
      'BC-157',
      'BC-158',
      'BC-159',
      'BC-160',
      'BC-161',
      'BC-162',
      'BC-163',
      'BC-164',
      'BC-165',
      'BC-166',
      'BC-167',
      'BC-168',
      'BC-169',
      'BC-170',
      'BC-171',
      'BC-172',
      'BC-173',
      'BC-174',
      'BC-175',
      'BC-176',
      'BC-177',
      'BC-178',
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
