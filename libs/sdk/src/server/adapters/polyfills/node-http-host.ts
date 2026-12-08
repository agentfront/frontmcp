import { type ExpressHostAdapterOptions } from '../host-adapter.shared';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';

/** The built-in node:http host. */
export function createNodeHttpHost(options: ExpressHostAdapterOptions): NodeHttpHostAdapter {
  return new NodeHttpHostAdapter(options);
}
