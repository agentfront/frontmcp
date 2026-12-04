/**
 * The CLI's rewritten regular expressions and string parsers give the same results as the
 * expressions they replaced, and stay linear on inputs that made those take quadratic time.
 *
 * Each `previous*` below is the code as it was; a seeded generator feeds both the same strings.
 */

import { trimTrailing } from '@frontmcp/utils';

import {
  TABLE_ASSIGNMENT,
  withoutComment,
  withoutTrailingLineBreaks,
} from '../build/adapters/wrangler-durable-objects';
import { TOML_ASSIGNMENT } from '../build/adapters/wrangler-toml';
import { replaceCodexBlock, stripCodexBlock } from '../build/exec/cli-runtime/plugin-emitter';
import { hasFrontmatter } from '../build/exec/cli-runtime/skill-md-compose';
import { parseAuthor } from '../build/mcpb/manifest';
import { withPlaceholders } from '../registry/validate';
import { safeSkillSlug } from '../skills/exporters/sanitize';
import { extractFrontmatterDescription } from '../skills/install';
import { workspacePatternSegments } from '../upgrade/project';

/** A 32-bit xorshift generator: integer-only, so every bit of its state stays exact. */
function xorshift32(seed: number): () => number {
  let state = seed | 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

/** Deterministic strings over `alphabet`, so a failure names a reproducible input. Every token appears. */
function samples(alphabet: string[], count = 4000, maxLength = 12): string[] {
  const next = xorshift32(0x2f6b1d);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let text = '';
    for (let j = next() % (maxLength + 1); j > 0; j--) text += alphabet[next() % alphabet.length];
    out.push(text);
  }
  const missing = alphabet.filter((token) => !out.some((text) => text.includes(token)));
  if (missing.length > 0) throw new Error(`the samples leave out ${JSON.stringify(missing)}`);
  return out;
}

/** The parts of a match that callers read. */
function groupsOf(match: RegExpMatchArray | null): unknown {
  return match ? { groups: [...match], index: match.index } : null;
}

/** Milliseconds `run` takes. */
function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const SPACES = [' ', '\t', '\u00a0', '\r', '\u2028', '\n'];
const LONG = 100_000;

describe('wrangler.toml assignments', () => {
  const previousTable = /^\s*([A-Za-z0-9_.\-"']+)\s*=\s*(.*)$/;
  const previousTopLevel = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$/;

  it('read the same key and value as before', () => {
    const lines = [
      'name = "worker"',
      'main="dist/index.js"',
      '  compatibility_date   =   "2026-01-01"  ',
      'flags = [',
      'empty =',
      'empty =   ',
      '"quoted.key" = 1',
      'a.b = c # comment',
      'key = value\r',
      'key =\r value',
      '= value',
      '# key = value',
    ];
    for (const line of [...lines, ...samples(['k', '=', 'v', '"', '.', ...SPACES])]) {
      expect([line, groupsOf(line.match(TABLE_ASSIGNMENT))]).toEqual([line, groupsOf(line.match(previousTable))]);
      expect([line, groupsOf(line.match(TOML_ASSIGNMENT))]).toEqual([line, groupsOf(line.match(previousTopLevel))]);
    }
  });

  it('take linear time on a long run of spaces that fails at the end', () => {
    const line = `key =${' '.repeat(LONG)}x\r`;
    expect(timed(() => [TABLE_ASSIGNMENT.exec(line), TOML_ASSIGNMENT.exec(line)])).toBeLessThan(50);
  });
});

describe('withoutComment', () => {
  it('removes the same comment as `/#.*$/`', () => {
    for (const text of [
      '[vars] # note',
      'a # b # c',
      'no comment',
      '#',
      'a #\rb',
      'a\r# b',
      ...samples(['#', 'a', ' ', '\r', '\u2028']),
    ]) {
      expect([text, withoutComment(text)]).toEqual([text, text.replace(/#.*$/, '')]);
    }
  });

  it('takes linear time on a long run of `#` that fails at the end', () => {
    const text = `${'#'.repeat(LONG)}\r`;
    expect(timed(() => withoutComment(text))).toBeLessThan(50);
  });
});

describe('withoutTrailingLineBreaks', () => {
  it('removes the same line breaks as `/(\\r?\\n)+$/`', () => {
    for (const text of ['a\n', 'a\r\n\r\n', 'a\r', 'a\n\r', 'a\r\r\n', '\n\n', '', ...samples(['a', '\r', '\n'])]) {
      expect([text, withoutTrailingLineBreaks(text)]).toEqual([text, text.replace(/(\r?\n)+$/, '')]);
    }
  });

  it('takes linear time on a long run of line breaks that fails at the end', () => {
    const text = `${'\n'.repeat(LONG)}x`;
    expect(timed(() => withoutTrailingLineBreaks(text))).toBeLessThan(50);
  });
});

describe('parseAuthor', () => {
  function previousParseAuthor(author: string): unknown {
    const match = author.match(/^([^<(]+?)(?:\s*<([^>]+)>)?(?:\s*\(([^)]+)\))?$/);
    if (!match || !match[1]) return { name: author };
    const [, name, email, url] = match;
    return {
      name: name.trim(),
      ...(email ? { email: email.trim() } : {}),
      ...(url ? { url: url.trim() } : {}),
    };
  }

  it('reads the same name, email and url as before', () => {
    const authors = [
      'Jane Doe',
      'Jane Doe <jane@example.com>',
      'Jane Doe <jane@example.com> (https://example.com)',
      'Jane Doe (https://example.com)',
      'Jane Doe<jane@example.com>(https://example.com)',
      '  Jane   <  jane@example.com  >   (  https://example.com  )  ',
      '<jane@example.com>',
      '(https://example.com)',
      'Jane <>',
      'Jane ()',
      'Jane <a> b',
      'Jane <a> (b) c',
      'Jane (a) <b>',
      'Jane <a<b> (c(d)',
      '   ',
    ];
    for (const author of [...authors, ...samples(['J', ' ', '\t', '\n', '<', '>', '(', ')', 'x'])]) {
      if (!author) continue;
      expect([author, parseAuthor(author)]).toEqual([author, previousParseAuthor(author)]);
    }
  });

  it('takes linear time on a long name of spaces that fails at the end', () => {
    const author = `a${' '.repeat(LONG)}<`;
    expect(timed(() => parseAuthor(author))).toBeLessThan(50);
  });
});

describe('extractFrontmatterDescription', () => {
  function previousExtract(content: string): string | undefined {
    if (!hasFrontmatter(content)) return undefined;
    const end = content.indexOf('\n---', 4);
    if (end < 0) return undefined;
    const frontmatter = content.slice(4, end);
    const match = frontmatter.match(/^description:\s*(.+)$/m);
    if (!match) return undefined;
    const raw = match[1].trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      try {
        return JSON.parse(raw.replace(/^'/, '"').replace(/'$/, '"'));
      } catch {
        return raw.slice(1, -1);
      }
    }
    return raw;
  }

  it('reads the same description as before', () => {
    const bodies = [
      'description: Does things',
      'name: x\ndescription:   "Quoted"  \nlicense: MIT',
      "description: 'single'",
      'description:',
      'description:   ',
      'description:\n  next line',
      'description:\nname: x',
      'description: \t\r',
      'description:\u2028x',
    ];
    const generated = [...samples(['description:', 'x', ' ', '\t', '\n', '\r', '\u2028', '"'], 4000, 6)];
    for (const body of [...bodies, ...generated]) {
      const content = `---\n${body}\n---\n# Skill\n`;
      expect([body, extractFrontmatterDescription(content)]).toEqual([body, previousExtract(content)]);
    }
  });

  it('takes linear time on a long run of spaces', () => {
    const content = `---\ndescription:${' \t'.repeat(LONG / 2)}\n\n---\n`;
    expect(timed(() => extractFrontmatterDescription(content))).toBeLessThan(50);
  });
});

describe('Codex config blocks', () => {
  const start = '# frontmcp:codex-start:demo';
  const end = '# frontmcp:codex-end:demo';

  it('end the existing config in one line break before a new block, as before', () => {
    for (const existing of ['a = 1', 'a = 1\n', 'a = 1\n\n\n', '\n', 'a\n\nb\n\n']) {
      const kept = existing.replace(/\n*$/, '\n');
      expect(replaceCodexBlock(existing, 'demo', 'NEW')).toBe(`${kept}\nNEW\n`);
    }
    expect(replaceCodexBlock('', 'demo', 'NEW')).toBe('NEW\n');
  });

  it('keep one line break before a stripped block, as before', () => {
    for (const before of ['', 'a = 1\n', 'a = 1\n\n\n', '\n\n']) {
      const existing = `${before}${start}\nold\n${end}\nb = 2\n`;
      const kept = before.replace(/\n+$/, '\n');
      expect(stripCodexBlock(existing, 'demo')).toBe(`${kept}\nb = 2\n`.replace(/\n{3,}/g, '\n\n'));
    }
  });

  it('take linear time on a long run of line breaks that fails at the end', () => {
    const existing = `${'\n'.repeat(LONG)}x`;
    expect(timed(() => replaceCodexBlock(existing, 'demo', 'NEW'))).toBeLessThan(50);
    expect(trimTrailing(existing, '\n')).toBe(existing);
  });
});

describe('withPlaceholders', () => {
  it('replaces the same `{name}` parts as `/\\{[^}]+\\}/g`', () => {
    const values = [
      'https://{host}/mcp',
      'https://{host}:{port}/{path}',
      'https://example.com/{}',
      'https://{{nested}}',
      '{a}{b}',
      '{',
      '}{',
      '{{{',
    ];
    for (const value of [...values, ...samples(['{', '}', 'a', '/'])]) {
      expect([value, withPlaceholders(value)]).toEqual([value, value.replace(/\{[^}]+\}/g, 'placeholder')]);
    }
  });

  it('takes linear time on a long run of `{` without a `}`', () => {
    const value = `https://${'{'.repeat(LONG)}`;
    expect(timed(() => withPlaceholders(value))).toBeLessThan(50);
  });
});

describe('safeSkillSlug', () => {
  function previousSlug(name: string): string {
    const slug = name
      .normalize('NFKD')
      .split('')
      .filter((c) => c.charCodeAt(0) > 0x1f)
      .join('')
      .replace(/[\\/]/g, '-')
      .replace(/^\.+/, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80);
    return slug.length > 0 ? slug.toLowerCase() : 'skill';
  }

  it('gives the same slug as before', () => {
    for (const name of [
      'My Skill',
      '../etc/passwd',
      '-.-a-.-',
      '...',
      'a.b-c',
      ...samples(['a', '-', '.', '/', ' ']),
    ]) {
      expect([name, safeSkillSlug(name)]).toEqual([name, previousSlug(name)]);
    }
  });

  it('takes linear time on a long run of dots and dashes', () => {
    const name = `a${'.-'.repeat(LONG / 2)}a!`;
    expect(timed(() => safeSkillSlug(name))).toBeLessThan(50);
  });
});

describe('workspacePatternSegments', () => {
  const previous = (pattern: string) => pattern.replace(/^\.\//, '').replace(/\/+$/, '').split('/').filter(Boolean);

  it('splits a workspace glob into the same segments as before', () => {
    const patterns = ['packages/*', './apps/*/', 'libs//', '././a', './/a', '/', '', './', 'a/b/c///'];
    for (const pattern of [...patterns, ...samples(['.', '/', 'a', '*'])]) {
      expect([pattern, workspacePatternSegments(pattern)]).toEqual([pattern, previous(pattern)]);
    }
  });

  it('takes linear time on a long run of slashes that fails at the end', () => {
    const pattern = `${'/'.repeat(LONG)}x`;
    expect(timed(() => workspacePatternSegments(pattern))).toBeLessThan(50);
  });
});
