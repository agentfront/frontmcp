// hostKit(): what @frontmcp/host-express and a host of your own are built from (#1539).
import { hostKit } from '../base.host.adapter';
import { ExpressHostAdapter } from '../express.host.adapter';
import { HttpListener, planHostValidation } from '../host-adapter.shared';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { UserContentListener } from '../user-content.listener';

describe('hostKit', () => {
  it('hands out the pieces the built-in hosts are made of', () => {
    expect(hostKit().HttpListener).toBe(HttpListener);
    expect(hostKit().planHostValidation).toBe(planHostValidation);
  });

  it("loads the SDK's Express host and user-content listener", () => {
    expect(hostKit().loadExpressHost()).toMatchObject({ ExpressHostAdapter, UserContentListener });
  });

  it('builds the built-in host as 2.0 runs it', () => {
    const host = hostKit().createBuiltInHost();

    expect(host).toBeInstanceOf(NodeHttpHostAdapter);
    expect(host.getHandler()).toBe(host.getRequestListener());
  });
});
