import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { copySkillAssets } from '../skill-assets';
import type { ExtractedSkillAsset } from '../cli-runtime/schema-extractor';

describe('copySkillAssets', () => {
  let tmpDir: string;
  let srcDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-assets-'));
    srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-src-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  });

  it('returns zero when no assets provided', () => {
    const result = copySkillAssets(tmpDir, []);
    expect(result.copiedCount).toBe(0);
    expect(result.skillsDir).toBe('');
    expect(fs.existsSync(path.join(tmpDir, '_skills'))).toBe(false);
  });

  it('copies instruction file with flat naming', () => {
    const instr = path.join(srcDir, 'SKILL.md');
    fs.writeFileSync(instr, '# hi');

    const result = copySkillAssets(tmpDir, [
      { skillName: 'greet', instructionFile: instr },
    ]);

    expect(result.copiedCount).toBe(1);
    const dest = path.join(tmpDir, '_skills', 'greet--SKILL.md');
    expect(fs.existsSync(dest)).toBe(true);
    expect(fs.readFileSync(dest, 'utf-8')).toBe('# hi');
  });

  it('leaves files and folders whose names begin with a dot, and links to them, out of the copy', () => {
    const references = path.join(srcDir, '.work', 'references');
    fs.mkdirSync(path.join(references, '.drafts'), { recursive: true });
    fs.writeFileSync(path.join(references, 'guide.md'), 'guide');
    fs.writeFileSync(path.join(references, '.notes.md'), 'notes');
    fs.writeFileSync(path.join(references, '.drafts', 'next.md'), 'next');
    fs.symlinkSync('.notes.md', path.join(references, 'linked.md'));

    copySkillAssets(tmpDir, [{ skillName: 'alpha', resourceDirs: { references } }]);

    expect(fs.readdirSync(path.join(tmpDir, '_skills', 'alpha--references'))).toEqual(['guide.md']);
  });

  it.each(['.', 'src/..'])('copies a folder below a hidden one when its path goes through %s', (detour) => {
    const references = path.join(srcDir, '.claude', 'references');
    fs.mkdirSync(references, { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'src'));
    fs.writeFileSync(path.join(references, 'guide.md'), 'guide');
    fs.writeFileSync(path.join(references, '.notes.md'), 'notes');

    const resourceDirs = { references: `${srcDir}/${detour}/.claude/references` };
    copySkillAssets(tmpDir, [{ skillName: 'alpha', resourceDirs }]);

    expect(fs.readdirSync(path.join(tmpDir, '_skills', 'alpha--references'))).toEqual(['guide.md']);
  });

  it('copies resource directories recursively and emits manifest', () => {
    const refDir = path.join(srcDir, 'references');
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, 'r.md'), 'ref');

    const asset: ExtractedSkillAsset = {
      skillName: 'alpha',
      resourceDirs: { references: refDir },
    };

    const result = copySkillAssets(tmpDir, [asset]);

    expect(result.copiedCount).toBe(1);
    const copied = path.join(tmpDir, '_skills', 'alpha--references', 'r.md');
    expect(fs.existsSync(copied)).toBe(true);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '_skills', 'manifest.json'), 'utf-8'),
    );
    expect(manifest.alpha.references).toBe('_skills/alpha--references');
  });

  it('stages inline instructions as a file so the installed bin can read them', () => {
    const result = copySkillAssets(tmpDir, [{ skillName: 'math', instructionContent: '# Math body' }]);

    expect(result.copiedCount).toBe(1);
    expect(fs.readFileSync(path.join(tmpDir, '_skills', 'math--instructions.md'), 'utf-8')).toBe('# Math body');
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, '_skills', 'manifest.json'), 'utf-8'));
    expect(manifest.math.instructions).toBe('_skills/math--instructions.md');
  });

  it('keeps a skill whose name holds path separators inside _skills/', () => {
    const outDir = path.join(tmpDir, 'out');
    const refDir = path.join(srcDir, 'references');
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, 'r.md'), 'ref');

    copySkillAssets(outDir, [
      { skillName: '../../escaped', instructionContent: '# body', resourceDirs: { references: refDir } },
    ]);

    expect(fs.readdirSync(tmpDir)).toEqual(['out']);
    expect(fs.readdirSync(path.join(outDir, '_skills')).sort()).toEqual([
      '..%2F..%2Fescaped--instructions.md',
      '..%2F..%2Fescaped--references',
      'manifest.json',
    ]);
  });

  it('skips missing instruction files without throwing', () => {
    const result = copySkillAssets(tmpDir, [
      { skillName: 'ghost', instructionFile: '/does/not/exist.md' },
    ]);
    expect(result.copiedCount).toBe(0);
  });
});
