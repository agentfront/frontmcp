/** Which keys a shared session may start a server for; its moves between real servers run in demo-e2e-shared-server. */
import { mayStartServerOf } from '../shared-attach';

describe('a shared session that moves to another key', () => {
  it('may start only its first key, with its own entry, and the keys its entries name', () => {
    const options = { key: 'one', entries: { two: '/srv/two.js' } };
    expect(mayStartServerOf(options, 'one')).toBe(true);
    expect(mayStartServerOf(options, 'two')).toBe(true);
    expect(mayStartServerOf(options, 'three')).toBe(false);
    expect(mayStartServerOf(options, 'constructor')).toBe(false);
  });
});
