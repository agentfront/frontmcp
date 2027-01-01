/** The line that names what a schema refuses in a value. */
import { textOfProblems } from '../openapi.problem-text';

describe('textOfProblems', () => {
  it('names each problem with its place', () => {
    const problems = [
      { path: ['rows', 1, 'id'], message: 'expected number' },
      { path: [], message: 'expected object' },
    ];
    expect(textOfProblems(problems)).toBe('rows.1.id: expected number; input: expected object');
    expect(textOfProblems(problems, { root: '<root>', hasMore: true })).toBe(
      'rows.1.id: expected number; <root>: expected object; and more',
    );
  });

  it('cuts the place and the text of a problem to 500 characters', () => {
    expect(textOfProblems([{ path: ['p'.repeat(501)], message: 'm'.repeat(501) }])).toBe(
      `${'p'.repeat(500)}...: ${'m'.repeat(500)}...`,
    );
  });

  it('names as many problems as about 4,000 characters hold', () => {
    const problems = Array.from({ length: 20 }, () => ({ path: ['p'], message: 'm'.repeat(600) }));
    const text = textOfProblems(problems);

    expect(text.match(/p: m+/g)).toHaveLength(7);
    expect(text).toMatch(/; and more$/);
    expect(text.length).toBeLessThan(4_100);
  });

  it('changes a text before it cuts it', () => {
    const problem = { path: [`${'p'.repeat(498)}word`], message: 'wrong' };
    expect(textOfProblems([problem], { change: (text) => text.replace('word', '-') })).toBe(
      `${'p'.repeat(498)}-: wrong`,
    );
  });
});
