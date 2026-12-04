/**
 * The block patterns of `markdownToHtml` read the same lines as the patterns they replaced,
 * and stay linear on a line with a long run of spaces that fails at the end.
 */

import { HEADING, LIST_ITEM, markdownToHtml, TASK_ITEM } from '../markdown';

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

/** The parts of a match the renderer reads. */
function groupsOf(match: RegExpExecArray | null): string[] | null {
  return match ? [...match] : null;
}

const LINES = [
  '# Title',
  '###   Spaced   title  ',
  '#\tTab',
  '# ',
  '#',
  '####### seven',
  '- item',
  '-   item  ',
  '* item',
  '  + nested',
  '1. first',
  '12.\tdozen',
  '- ',
  '-',
  '[ ] todo',
  '[x]   done',
  '[X] ',
  '[x]',
  '# heading\r',
  '- item\r',
  '# \r',
  '- \u00a0item',
  '# a\u2028b',
];

describe('markdown block patterns', () => {
  const previous = {
    heading: /^(#{1,6})\s+(.*)$/,
    item: /^\s*([-*+]|\d+\.)\s+(.*)$/,
    task: /^\[([ xX])\]\s+(.*)$/,
  };

  it('match the same lines, with the same parts, as before', () => {
    const next = xorshift32(7);
    const alphabet = ['#', '-', '1.', '[x]', ' ', '\t', '\r', '\u00a0', 'a'];
    const generated: string[] = [];
    for (let i = 0; i < 4000; i++) {
      let line = '';
      for (let j = next() % 10; j > 0; j--) line += alphabet[next() % alphabet.length];
      generated.push(line);
    }
    expect(alphabet.filter((token) => !generated.some((line) => line.includes(token)))).toEqual([]);
    for (const line of [...LINES, ...generated]) {
      expect([line, groupsOf(HEADING.exec(line))]).toEqual([line, groupsOf(previous.heading.exec(line))]);
      expect([line, groupsOf(LIST_ITEM.exec(line))]).toEqual([line, groupsOf(previous.item.exec(line))]);
      expect([line, groupsOf(TASK_ITEM.exec(line))]).toEqual([line, groupsOf(previous.task.exec(line))]);
    }
  });

  it('render a line with a long run of spaces that fails at the end in linear time', () => {
    const spaces = ' '.repeat(100_000);
    const started = performance.now();
    markdownToHtml(`#${spaces}x\r`);
    markdownToHtml(`-${spaces}x\r`);
    markdownToHtml(`- [x]${spaces}x\r`, { gfm: true });
    expect(performance.now() - started).toBeLessThan(50);
  });
});
