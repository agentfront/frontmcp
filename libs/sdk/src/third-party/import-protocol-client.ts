// The `import` variant of `#protocol-client`: an ESM build loads the MCP client the first time it connects.
import { importOptionalPeer } from '../utils/dynamic-import.utils';
import type { ProtocolClientModule } from './protocol-client';

export const loadProtocolClient = (): Promise<ProtocolClientModule> =>
  importOptionalPeer(
    '@modelcontextprotocol/client',
    'The MCP client (connect() and remote apps)',
    () => import('@frontmcp/protocol/client'),
  );
