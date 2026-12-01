import { type ExpressHostAdapterOptions } from '../host-adapter.shared';
import { type HostNotices } from '../host-notices';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { BUILT_IN_FLAVOR, detectExpressFlavor } from '../node-http/flavor';

/** The node:http host, native without Express or with `future`; undefined when it cannot stand in for Express. */
export function createNodeHttpHost(
  options: ExpressHostAdapterOptions,
  settings: { future?: boolean; notices?: HostNotices } = {},
): NodeHttpHostAdapter | undefined {
  const flavor = detectExpressFlavor();
  if (settings.future || flavor === null) {
    return new NodeHttpHostAdapter(options, BUILT_IN_FLAVOR, { native: true, notices: settings.notices });
  }
  return flavor ? new NodeHttpHostAdapter(options, flavor, { notices: settings.notices }) : undefined;
}
