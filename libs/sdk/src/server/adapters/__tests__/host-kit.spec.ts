// hostKit(): what @frontmcp/host-express and a host of your own are built from (#1539).
import { hostKit } from '../base.host.adapter';
import { HttpListener, planHostValidation } from '../host-adapter.shared';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';

describe('hostKit', () => {
  it('hands out the pieces the built-in hosts are made of', () => {
    expect(hostKit().HttpListener).toBe(HttpListener);
    expect(hostKit().planHostValidation).toBe(planHostValidation);
  });

  it('has no Express host of its own: that is @frontmcp/host-express', () => {
    expect(Object.keys(hostKit())).not.toContain('loadExpressHost');
  });

  it('builds the built-in host', () => {
    const host = hostKit().createBuiltInHost();

    expect(host).toBeInstanceOf(NodeHttpHostAdapter);
    expect(host.getHandler()).toBe(host.getRequestListener());
  });
});
