import * as edge from '../index';
import * as decoratedWorker from '../decorated-worker';

/**
 * The Worker that `frontmcp build --target cloudflare` writes with deployments[].sessions imports
 * `createDecoratedWorker` from the package root, so the root has to expose it as the module defines it.
 */
describe('@frontmcp/edge public API', () => {
  it('exports the decorated Worker the cloudflare build target imports', () => {
    expect(edge.createDecoratedWorker).toBe(decoratedWorker.createDecoratedWorker);
    expect(edge.DEFAULT_DECORATED_SESSION_BINDING).toBe('FRONTMCP_SESSIONS');
  });
});
