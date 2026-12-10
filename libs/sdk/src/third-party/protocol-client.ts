// `#protocol-client` everywhere but an ESM import: `@frontmcp/protocol/client`, whose require() variant loads on first read.
import * as protocolClient from '@frontmcp/protocol/client';

export type ProtocolClientModule = typeof protocolClient;

// Reading Client loads it, so a missing @modelcontextprotocol/client fails here with the package to install
export const loadProtocolClient = async (): Promise<ProtocolClientModule> => {
  void protocolClient.Client;
  return protocolClient;
};
