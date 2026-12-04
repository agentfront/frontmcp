/**
 * The block patterns of `markdownToHtml` read the same lines as the patterns they replaced,
 * and stay linear on a line with a long run of spaces that fails at the end.
 */

import { HEADING, LIST_ITEM, markdownToHtml, TASK_ITEM } from '../markdown';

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
  '-  item',
  '# a b',
];

describe('markdown block patterns', () => {
  const previous = {
    heading: /^(#{1,6})\s+(.*)$/,
    item: /^\s*([-*+]|\d+\.)\s+(.*)$/,
    task: /^\[([ xX])\]\s+(.*)$/,
  };

  it('match the same lines, with the same parts, as before', () => {
    let seed = 7;
    const alphabet = ['#', '-', '1.', '[x]', ' ', '\t', '\r', ' ', 'a'];
    const generated: string[] = [];
    for (let i = 0; i < 4000; i++) {
      let line = '';
      for (let j = (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 10; j > 0; j--) {
        line += alphabet[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % alphabet.length];
      }
      generated.push(line);
    }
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
