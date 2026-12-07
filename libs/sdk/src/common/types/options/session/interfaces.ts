// common/types/options/session/interfaces.ts
// Explicit TypeScript interfaces for session configuration

import { type AIPlatformType } from '../../auth/session.types';

/**
 * Session mode type.
 */
export type SessionMode = 'stateful' | 'stateless';

/**
 * A single platform mapping entry for custom client-to-platform detection.
 */
export interface PlatformMappingEntryInterface {
  /** Pattern to match against clientInfo.name (string for exact match, RegExp for pattern) */
  pattern: string | RegExp;
  /** The platform type to assign when pattern matches */
  platform: AIPlatformType;
}

/**
 * Configuration for platform detection from MCP client info.
 */
export interface PlatformDetectionConfigInterface {
  /**
   * Custom mappings, checked first: a match wins over the MCP Apps capability and over the
   * keyword detection, so a mapping can opt a client that declares MCP Apps out of it.
   * Mappings are evaluated in order; first match wins.
   */
  mappings?: PlatformMappingEntryInterface[];
  /**
   * If true, skip default detection when no custom mapping matches.
   * The platform will be 'unknown' instead of attempting keyword-based detection
   * (a client that declares the MCP Apps extension is still 'ext-apps').
   * @default false
   */
  customOnly?: boolean;
}
