/**
 * The renderer's rewritten patterns give the same results as the patterns they replaced,
 * and stay linear on content that made those take quadratic time.
 */

import { hasMarkdownLink } from '../../runtime/content-detector';
import { MdxRenderer } from '../mdx';
import { rewriteExportDefault } from '../react';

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
  const next = xorshift32(0x51ed);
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

/** Milliseconds `run` takes. */
function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const LONG = 100_000;

describe('rewriteExportDefault', () => {
  const previous = (source: string) =>
    source
      .replace(/^export\s+default\s+(function|class)\b/gm, 'var __default__ = $1')
      .replace(/^export\s+default\s+(\([^)]*\)\s*=>)/gm, 'var __default__ = $1')
      .replace(/^export\s+default\s+(\w+)\s*;?\s*$/gm, 'var __default__ = $1;');

  it('rewrites the same text as before', () => {
    const sources = [
      'export default Foo;',
      'export default Foo',
      'export default Foo ;  ',
      'export default Foo\n\nconst x = 1;',
      'export default Foo;\n\n\nconst x = 1;',
      'export default Foo ; \n \nnext',
      'export default Foo;;',
      'export default Foo; // done',
      'export default function App() {}',
      'export default () => null',
    ];
    const generated = samples(['export default Foo', ';', ' ', '\t', '\n', '\r', 'x'], 4000, 6);
    for (const source of [...sources, ...generated]) {
      expect([source, rewriteExportDefault(source)]).toEqual([source, previous(source)]);
    }
  });

  it('takes linear time on a long run of spaces that fails at the end', () => {
    const source = `export default Foo${' '.repeat(LONG)}x`;
    expect(timed(() => rewriteExportDefault(source))).toBeLessThan(50);
  });
});

describe('bullet-list detection', () => {
  const previous = /^\s*[-*+]\s+\S/m;
  const renderer = new MdxRenderer();
  const previousCanHandle = (content: string) =>
    /^---\s*\n/.test(content) ||
    /import\s+/.test(content) ||
    /<[A-Z]/.test(content) ||
    /^#{1,6}\s+\S/m.test(content) ||
    previous.test(content);

  it('detects the same content as before', () => {
    const contents = ['- item', '  * item', '\n\n+ item', 'text\n - item', '-item', '- ', ' \r\n\t- x', 'a - b'];
    for (const content of [...contents, ...samples(['-', '*', ' ', '\t', '\n', '\r', '\u2028', 'x'])]) {
      expect([content, renderer.canHandle(content)]).toEqual([content, previousCanHandle(content)]);
    }
  });

  it('takes linear time on many empty lines', () => {
    const content = `${'\n'.repeat(LONG)}x`;
    expect(timed(() => renderer.canHandle(content))).toBeLessThan(50);
  });
});

describe('hasMarkdownLink', () => {
  const previous = /\[[^\]]+\]\([^)]+\)/;

  it('finds the same links as before', () => {
    const contents = [
      '[label](https://example.com)',
      'see [a](b) here',
      '[](b)',
      '[a]()',
      '[a] (b)',
      '[[a](b)',
      '[a]](b)',
      '[a](b',
      '[a][b](c)',
      '[[](x)',
      'no link',
    ];
    for (const content of [...contents, ...samples(['[', ']', '(', ')', 'a'])]) {
      expect([content, hasMarkdownLink(content)]).toEqual([content, previous.test(content)]);
    }
  });

  it('takes linear time on many `[` without a `]`, and many `[a](` without a `)`', () => {
    const brackets = '['.repeat(LONG);
    const openLinks = '[a]('.repeat(LONG / 4);
    expect(timed(() => [hasMarkdownLink(brackets), hasMarkdownLink(openLinks)])).toBeLessThan(50);
  });
});
