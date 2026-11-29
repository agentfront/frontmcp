import { peopleLogoutPath } from '../people-sign-in.routes';

describe('peopleLogoutPath', () => {
  it("serves sign-out under the cookie's path, whatever slashes end it", () => {
    expect(peopleLogoutPath('/')).toBe('/_frontmcp/people/logout');
    expect(peopleLogoutPath('/board')).toBe('/board/_frontmcp/people/logout');
    expect(peopleLogoutPath('/board//')).toBe('/board/_frontmcp/people/logout');
  });

  it('reads a path of many slashes in linear time', () => {
    const slashes = '/'.repeat(100_000);
    const started = performance.now();

    expect(peopleLogoutPath(`${slashes}x${slashes}`).endsWith('x/_frontmcp/people/logout')).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
