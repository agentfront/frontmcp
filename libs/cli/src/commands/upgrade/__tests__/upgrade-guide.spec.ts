import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Writable } from 'stream';

import { entryLink, findUpgradeGuide, loadBreakingChanges, UPGRADE_GUIDE_FILE } from '../breaking-changes';
import { printUpgradeGuide, runUpgradeCommand } from '../upgrade';
import { UpgradeError } from '../versions';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const PARTS = ['**Applies when:**', '**Change:**', '**Verify:**'];

/** Each `#### <id>: <title>` section of the guide, up to the next heading; `#` lines in code blocks are no headings. */
function entrySections(markdown: string): { id: string; title: string; body: string }[] {
  const sections: { id: string; title: string; body: string }[] = [];
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('```')) inFence = !inFence;
    const isHeading = !inFence && /^#{1,4} /.test(line);
    const match = isHeading ? /^#### (BC2-\d+): (.+)$/.exec(line) : null;
    // Prettier escapes Markdown characters in a heading (`\*`); the catalog title has none
    if (match) sections.push({ id: match[1], title: match[2].replace(/\\(.)/g, '$1'), body: '' });
    else if (isHeading) sections.push({ id: '', title: '', body: '' });
    if (sections.length > 0) sections[sections.length - 1].body += `${line}\n`;
  }
  return sections.filter((section) => section.id);
}

describe(UPGRADE_GUIDE_FILE, () => {
  const guide = fs.readFileSync(path.join(REPO_ROOT, UPGRADE_GUIDE_FILE), 'utf8');
  const catalog = loadBreakingChanges(path.join(REPO_ROOT, 'breaking-changes.v2.json'));
  const sections = entrySections(guide);

  it('has a section for every entry of breaking-changes.v2.json, under its title, in catalog order', () => {
    const catalogIds = new Set(catalog.map((entry) => entry.id));
    const listed = sections.filter((section) => catalogIds.has(section.id));
    expect(
      catalog.filter((entry) => !listed.some((section) => section.id === entry.id)).map((entry) => entry.id),
    ).toEqual([]);
    expect(listed.map((section) => `${section.id}: ${section.title}`)).toEqual(
      [...catalog].sort((a, b) => order(a.category) - order(b.category)).map((entry) => `${entry.id}: ${entry.title}`),
    );
  });

  it('gives every entry an Applies when, a Change and a Verify, in that order', () => {
    const ids = [...new Set([...catalog.map((entry) => entry.id), ...sections.map((section) => section.id)])];
    const incomplete = ids.flatMap((id) => {
      const section = sections.find((candidate) => candidate.id === id);
      if (!section) return [`${id}: no section`];
      const positions = PARTS.map((part) => section.body.search(new RegExp(`^${escapeRegExp(part)} \\S`, 'm')));
      const ordered = positions.every(
        (position, index) => position >= 0 && (index === 0 || position > positions[index - 1]),
      );
      return ordered
        ? []
        : [`${section.id}: ${PARTS.filter((_, index) => positions[index] < 0).join(', ') || 'out of order'}`];
    });
    expect(incomplete).toEqual([]);
  });

  it('links each entry to its heading in BREAKING_CHANGES.v2.md and names the automatic fix that covers it', () => {
    for (const entry of catalog) {
      const section = sections.find((candidate) => candidate.id === entry.id);
      expect({ id: entry.id, linked: section?.body.includes(`(${entryLink(entry)})`) }).toEqual({
        id: entry.id,
        linked: true,
      });
      if (entry.autoFix) {
        expect({
          id: entry.id,
          fix: section?.body.match(/^\*\*Change:\*\* `frontmcp upgrade` \(`([\w-]+)`\)/m)?.[1],
        }).toEqual({ id: entry.id, fix: entry.autoFix });
      }
    }
  });

  it('names in Phase 2 every peer an entry raises, at its range', () => {
    const phaseTwo = guide.slice(guide.indexOf('## Phase 2'), guide.indexOf('## Phase 3'));
    const peers = catalog.flatMap((entry) =>
      Object.entries(entry.peerRanges ?? {}).map(([name, range]) => `${entry.id} ${name}@${range}`),
    );

    expect(peers.length).toBeGreaterThan(0);
    expect(peers.filter((peer) => !phaseTwo.includes(`\`${peer.split(' ')[1]}\``))).toEqual([]);
  });

  it('has no TODO left', () => {
    expect(guide.split('\n').filter((line) => /\bTODO\b/.test(line))).toEqual([]);
  });
});

describe('frontmcp upgrade --guide', () => {
  let packageRoot: string;

  beforeEach(() => {
    packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-guide-'));
    fs.mkdirSync(path.join(packageRoot, 'src', 'commands', 'upgrade'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(packageRoot, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('ships the guide with the CLI package', () => {
    const project = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'libs/cli/project.json'), 'utf8'));
    expect(project.targets['build-tsc'].options.assets).toContain(UPGRADE_GUIDE_FILE);
    expect(project.targets['build-tsc'].inputs).toContain(`{workspaceRoot}/${UPGRADE_GUIDE_FILE}`);
  });

  it('finds the guide at the repository root, and next to the package.json of a published package', () => {
    expect(findUpgradeGuide()).toBe(path.join(REPO_ROOT, UPGRADE_GUIDE_FILE));
    fs.writeFileSync(path.join(packageRoot, UPGRADE_GUIDE_FILE), '# guide\n');
    expect(findUpgradeGuide(path.join(packageRoot, 'src', 'commands', 'upgrade'))).toBe(
      path.join(packageRoot, UPGRADE_GUIDE_FILE),
    );
  });

  it('fails with the name of the guide when the install lacks it', () => {
    const start = path.join(packageRoot, 'src', 'commands', 'upgrade');
    expect(() => findUpgradeGuide(start)).toThrow(UpgradeError);
    expect(() => findUpgradeGuide(start)).toThrow(`${UPGRADE_GUIDE_FILE} is missing from this frontmcp install.`);
  });

  it('prints the guide as it is, and resolves once it is written', async () => {
    const written: string[] = [];
    const output = new Writable({
      write(chunk: Buffer, _encoding, done) {
        setImmediate(() => {
          written.push(chunk.toString());
          done();
        });
      },
    });

    await printUpgradeGuide(output);

    expect(written).toEqual([fs.readFileSync(path.join(REPO_ROOT, UPGRADE_GUIDE_FILE), 'utf8')]);
  });

  it('prints the guide and looks up no version', async () => {
    const write = jest.spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
      (args.find((arg) => typeof arg === 'function') as (() => void) | undefined)?.();
      return true;
    });
    await runUpgradeCommand({ guide: true, to: 'not-a-version' });
    expect(write).toHaveBeenCalledWith(
      fs.readFileSync(path.join(REPO_ROOT, UPGRADE_GUIDE_FILE), 'utf8'),
      expect.any(Function),
    );
    expect(process.exitCode).not.toBe(1);
  });
});

/** The guide lists the changes, then the removals. */
function order(category: string): number {
  return category === 'removal' ? 1 : 0;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
