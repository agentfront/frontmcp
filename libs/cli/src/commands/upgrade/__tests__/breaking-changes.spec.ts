import * as fs from 'fs';
import * as path from 'path';

import { AUTO_FIXES } from '../auto-fixes';
import { entriesBetween, entryAnchor, entryLink, findCatalogFile, loadBreakingChanges } from '../breaking-changes';
import { parseVersion } from '../versions';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

describe('breaking-changes catalog', () => {
  const entries = loadBreakingChanges();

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

  it('says in BREAKING_CHANGES.v1.md which entries an automatic fix covers', () => {
    const markdown = fs.readFileSync(path.join(REPO_ROOT, 'BREAKING_CHANGES.v1.md'), 'utf8');
    const sections = markdown.split(/^## /m).slice(1);
    expect(sections.map((section) => section.slice(0, section.indexOf(':')))).toEqual(entries.map((entry) => entry.id));
    sections.forEach((section, index) => {
      const expected = entries[index].autoFix ? 'yes (`frontmcp upgrade`)' : 'no';
      expect(`${entries[index].id} ${/\*\*Automatic fix:\*\* (.*)/.exec(section)?.[1]}`).toBe(
        `${entries[index].id} ${expected}`,
      );
    });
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
