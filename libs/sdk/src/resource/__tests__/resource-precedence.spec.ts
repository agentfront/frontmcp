/** A template that names the URIs it serves is asked for the server its resource belongs to. */
import type { ResourceEntry, ScopeEntry } from '../../common';
import { keepsUri, serveOnly } from '../resource-precedence';

it('asks a template for the URIs it serves in the scope of its own providers', () => {
  const ownScope = {} as ScopeEntry;
  const template = {};
  serveOnly(template, { serves: (scope, _uri, { page }) => scope === ownScope && page === '1' });
  const instance = {
    record: { provide: template },
    providers: { getActiveScope: () => ownScope },
  } as unknown as ResourceEntry;

  expect(keepsUri({ instance, params: { page: '1' } }, 'docs://pages/1')).toBe(true);
  expect(keepsUri({ instance, params: { page: '2' } }, 'docs://pages/2')).toBe(false);
});
