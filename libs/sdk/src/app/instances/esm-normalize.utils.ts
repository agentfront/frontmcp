/**
 * @file esm-normalize.utils.ts
 * @description Utilities to normalize raw ESM module exports into typed definitions
 * usable by the ESM instance factories.
 *
 * Handles plain object exports with execute/read functions.
 * Decorated classes (@Tool/@Resource/@Prompt) are detected separately via
 * `isDecoratedToolClass` etc. and handled by the standard normalization path
 * in AppEsmInstance (full DI support).
 */

import { getMetadata, isClass } from '@frontmcp/di';
import { isValidMcpUri } from '@frontmcp/utils';

import {
  FrontMcpAgentTokens,
  FrontMcpJobTokens,
  FrontMcpLocalAppTokens,
  FrontMcpPromptTokens,
  FrontMcpProviderTokens,
  FrontMcpResourceTokens,
  FrontMcpSkillTokens,
  FrontMcpToolTokens,
  FrontMcpWorkflowTokens,
} from '../../common/tokens';
import type { EsmPromptDefinition, EsmResourceDefinition, EsmToolDefinition } from '../../esm-loader/factories';

// ═══════════════════════════════════════════════════════════════════
// DECORATED CLASS DETECTION
// ═══════════════════════════════════════════════════════════════════

/**
 * Check if a raw ESM export is a class decorated with @App.
 * Detects standard FrontMCP @App-decorated classes loaded from npm packages.
 */
export function isDecoratedAppClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpLocalAppTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Tool.
 * Uses the actual Symbol tokens from FrontMcpToolTokens (not string keys).
 */
export function isDecoratedToolClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpToolTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Resource.
 */
export function isDecoratedResourceClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpResourceTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Prompt.
 */
export function isDecoratedPromptClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpPromptTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Skill.
 */
export function isDecoratedSkillClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpSkillTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Job.
 */
export function isDecoratedJobClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpJobTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Agent.
 */
export function isDecoratedAgentClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpAgentTokens.type, raw) === true;
}

/**
 * Check if a raw ESM export is a class decorated with @Workflow.
 */
export function isDecoratedWorkflowClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpWorkflowTokens.type, raw) === true;
}

/** Check if a raw ESM export is a class decorated with @Provider. */
export function isDecoratedProviderClass(raw: unknown): boolean {
  return isClass(raw) && getMetadata(FrontMcpProviderTokens.type, raw) === true;
}

// ═══════════════════════════════════════════════════════════════════
// PLAIN OBJECT NORMALIZATION
// ═══════════════════════════════════════════════════════════════════

/**
 * What a plain-object entry declares, fields it inherits and the accessors and methods of its class included. Each is read
 * when it is used: an accessor of the package may work only later.
 */
function declaredFields(raw: object): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  // Up to `Object.prototype`, which a package loaded in a realm of its own has another one of
  for (let level = raw; level && !Object.hasOwn(level, 'isPrototypeOf'); level = Object.getPrototypeOf(level)) {
    for (const key of Object.getOwnPropertyNames(level)) {
      if (key === 'constructor' || Object.hasOwn(fields, key)) continue;
      Object.defineProperty(fields, key, { enumerable: true, get: () => (raw as Record<string, unknown>)[key] });
    }
  }
  return fields;
}

const isSchemaValue = (value: unknown): boolean =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

/**
 * Normalize a raw tool export from an ESM module into an EsmToolDefinition.
 *
 * Only handles plain objects: { name, description?, inputSchema?, execute }.
 * Decorated classes are detected by `isDecoratedToolClass()` and handled
 * through the standard `normalizeTool()` path in AppEsmInstance.
 *
 * @returns Normalized tool definition, or undefined if the export is not a valid plain-object tool
 */
export function normalizeToolFromEsmExport(raw: unknown): EsmToolDefinition | undefined {
  if (!raw || typeof raw !== 'object' || isClass(raw)) return undefined;

  const obj = raw as Record<string, unknown>;
  if (typeof obj['execute'] === 'function' && typeof obj['name'] === 'string') {
    const description = obj['description'];
    const inputSchema = obj['inputSchema'];
    const outputSchema = obj['outputSchema'];
    return {
      name: obj['name'] as string,
      description: typeof description === 'string' ? description : undefined,
      inputSchema: isSchemaValue(inputSchema) ? (inputSchema as Record<string, unknown>) : undefined,
      outputSchema: outputSchema && typeof outputSchema === 'object' ? outputSchema : undefined,
      execute: obj['execute'] as EsmToolDefinition['execute'],
      declared: declaredFields(obj),
    };
  }

  return undefined;
}

/**
 * Normalize a raw resource export from an ESM module into an EsmResourceDefinition.
 *
 * Only handles plain objects: { name, description?, uri, mimeType?, read }.
 * Decorated classes are detected by `isDecoratedResourceClass()` and handled
 * through the standard `normalizeResource()` path in AppEsmInstance.
 */
export function normalizeResourceFromEsmExport(raw: unknown): EsmResourceDefinition | undefined {
  if (!raw || typeof raw !== 'object' || isClass(raw)) return undefined;

  const obj = raw as Record<string, unknown>;
  if (typeof obj['read'] === 'function' && typeof obj['name'] === 'string' && typeof obj['uri'] === 'string') {
    const uri = obj['uri'] as string;
    if (!isValidMcpUri(uri)) return undefined;
    const description = obj['description'];
    const mimeType = obj['mimeType'];
    return {
      name: obj['name'] as string,
      description: typeof description === 'string' ? description : undefined,
      uri,
      mimeType: typeof mimeType === 'string' ? mimeType : undefined,
      read: obj['read'] as EsmResourceDefinition['read'],
      declared: declaredFields(obj),
    };
  }

  return undefined;
}

/**
 * Normalize a raw prompt export from an ESM module into an EsmPromptDefinition.
 *
 * Only handles plain objects: { name, description?, arguments?, execute }.
 * Decorated classes are detected by `isDecoratedPromptClass()` and handled
 * through the standard `normalizePrompt()` path in AppEsmInstance.
 */
export function normalizePromptFromEsmExport(raw: unknown): EsmPromptDefinition | undefined {
  if (!raw || typeof raw !== 'object' || isClass(raw)) return undefined;

  const obj = raw as Record<string, unknown>;
  if (typeof obj['execute'] === 'function' && typeof obj['name'] === 'string') {
    const description = obj['description'];
    const args = obj['arguments'];
    return {
      name: obj['name'] as string,
      description: typeof description === 'string' ? description : undefined,
      arguments: Array.isArray(args) ? (args as EsmPromptDefinition['arguments']) : undefined,
      execute: obj['execute'] as EsmPromptDefinition['execute'],
      declared: declaredFields(obj),
    };
  }

  return undefined;
}
