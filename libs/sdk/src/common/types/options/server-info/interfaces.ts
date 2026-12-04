// common/types/options/server-info/interfaces.ts
// Explicit TypeScript interfaces for server info configuration

import { type Icon } from '@frontmcp/protocol';

/**
 * Server information configuration options.
 */
export interface ServerInfoOptionsInterface {
  /**
   * The name of the server.
   */
  name: string;

  /**
   * The display title of the server.
   */
  title?: string;

  /**
   * What the server does, for people. Sent to clients in the `serverInfo` of the `initialize` result.
   */
  description?: string;

  /**
   * The version of the server.
   */
  version: string;

  /**
   * The website URL for the server.
   */
  websiteUrl?: string;

  /**
   * Icons for the server.
   */
  icons?: Icon[];
}
