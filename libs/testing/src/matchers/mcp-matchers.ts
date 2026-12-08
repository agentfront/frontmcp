/**
 * @file mcp-matchers.ts
 * @description Custom Jest matchers for MCP testing
 *
 * @example
 * ```typescript
 * import { test, expect } from '@frontmcp/testing';
 *
 * test('tools work', async ({ mcp }) => {
 *   const tools = await mcp.tools.list();
 *   expect(tools).toContainTool('my-tool');
 *
 *   const result = await mcp.tools.call('my-tool', {});
 *   expect(result).toBeSuccessful();
 *   expect(result).toHaveTextContent();
 * });
 * ```
 */

import type { MatcherFunction } from 'expect';

import { hasTransform, z, type ZodRawShape, type ZodType } from '@frontmcp/lazy-zod';
import type { Prompt, Resource, ResourceTemplate, Tool } from '@frontmcp/protocol';
import { findDroppedKeys } from '@frontmcp/utils';

import type { PromptResultWrapper, ResourceContentWrapper, ToolResultWrapper } from '../client/mcp-test-client.types';
import { formatReplayReport, type ReplayReport } from '../replay/replay-session';
import { uiMatchers } from '../ui/ui-matchers';

// ═══════════════════════════════════════════════════════════════════
// HELPER TYPES
// ═══════════════════════════════════════════════════════════════════

type ResultWrapper = ToolResultWrapper | ResourceContentWrapper;

// ═══════════════════════════════════════════════════════════════════
// TOOL MATCHERS
// ═══════════════════════════════════════════════════════════════════

/**
 * Check if tools array contains a tool with the given name
 */
const toContainTool: MatcherFunction<[toolName: string]> = function (received, toolName) {
  const tools = received as Tool[];

  if (!Array.isArray(tools)) {
    return {
      pass: false,
      message: () => `Expected an array of tools, but received ${typeof received}`,
    };
  }

  const pass = tools.some((t) => t.name === toolName);
  const availableTools = tools.map((t) => t.name).join(', ');

  return {
    pass,
    message: () =>
      pass
        ? `Expected tools not to contain "${toolName}"`
        : `Expected tools to contain "${toolName}", but got: [${availableTools}]`,
  };
};

/**
 * Check if result is successful (not an error)
 */
const toBeSuccessful: MatcherFunction<[]> = function (received) {
  const result = received as ResultWrapper;

  if (typeof result !== 'object' || result === null || !('isSuccess' in result)) {
    return {
      pass: false,
      message: () => `Expected a result wrapper object with isSuccess property`,
    };
  }

  const pass = result.isSuccess;

  return {
    pass,
    message: () =>
      pass
        ? 'Expected result not to be successful'
        : `Expected result to be successful, but got error: ${result.error?.message ?? 'unknown error'}`,
  };
};

/** The FrontMCP code of a failed call: `_meta.code` of an `isError` result, else `data.code` of its JSON-RPC error. */
function frontMcpCodeOf(result: ResultWrapper): unknown {
  const metaCode = (result as ToolResultWrapper).raw?._meta?.['code'];
  if (metaCode !== undefined) return metaCode;
  const data = result.error?.data;
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['code'] : undefined;
}

/**
 * Check if result is an error, optionally with a specific error code
 */
const toBeError: MatcherFunction<[expectedCode?: number | string]> = function (received, expectedCode) {
  const result = received as ResultWrapper;

  if (typeof result !== 'object' || result === null || !('isError' in result)) {
    return {
      pass: false,
      message: () => `Expected a result wrapper object with isError property`,
    };
  }

  // A string is the FrontMCP code: `_meta.code` of an `isError` result, or `data.code` of a JSON-RPC error
  const receivedCode = typeof expectedCode === 'string' ? frontMcpCodeOf(result) : result.error?.code;
  const codeMatches = expectedCode === undefined || receivedCode === expectedCode;
  const pass = result.isError && codeMatches;

  return {
    pass,
    message: () => {
      if (!result.isError) {
        return 'Expected result to be an error, but it was successful';
      }
      if (!codeMatches) {
        return `Expected error code ${expectedCode}, but got ${String(receivedCode)}`;
      }
      return 'Expected result not to be an error';
    },
  };
};

/**
 * Check that a `tools/call` was answered `upload_required` (the MCP files extension), with a target per file
 */
const toRequireUpload: MatcherFunction<[fileIds?: string[]]> = function (received, fileIds) {
  const raw = (received as ToolResultWrapper | undefined)?.raw as
    | { resultType?: unknown; uploads?: Array<{ fileId?: unknown }>; requestState?: unknown }
    | undefined;
  const isUploadRequest =
    raw?.resultType === 'upload_required' && Array.isArray(raw.uploads) && typeof raw.requestState === 'string';
  const listed = isUploadRequest ? (raw.uploads ?? []).map((upload) => String(upload.fileId)).sort() : [];
  const idsMatch = fileIds === undefined || JSON.stringify(listed) === JSON.stringify([...fileIds].sort());
  return {
    pass: isUploadRequest && idsMatch,
    message: () =>
      !isUploadRequest
        ? `Expected an upload_required result, got resultType ${String(raw?.resultType)}`
        : idsMatch
          ? 'Expected the call not to be answered upload_required'
          : `Expected upload targets for ${fileIds?.join(', ')}, got ${listed.join(', ')}`,
  };
};

/**
 * Check if tool result or resource content has text content, optionally containing specific text
 * Works with both ToolResultWrapper and ResourceContentWrapper
 */
const toHaveTextContent: MatcherFunction<[expectedText?: string]> = function (received, expectedText) {
  const result = received as ToolResultWrapper | ResourceContentWrapper;

  // Check if it's a valid wrapper object with text() method
  if (typeof result !== 'object' || result === null || !('text' in result)) {
    return {
      pass: false,
      message: () => `Expected a ToolResultWrapper or ResourceContentWrapper object with text method`,
    };
  }

  // Get text content - works for both wrapper types
  const text = result.text();

  // Check if has text content - ToolResultWrapper has hasTextContent, ResourceContentWrapper uses text() !== undefined
  const hasText = 'hasTextContent' in result ? result.hasTextContent() : text !== undefined;

  let pass = hasText;

  if (pass && expectedText !== undefined) {
    pass = text?.includes(expectedText) ?? false;
  }

  return {
    pass,
    message: () => {
      if (!hasText) {
        return 'Expected result to have text content';
      }
      if (expectedText !== undefined && !text?.includes(expectedText)) {
        return `Expected text to contain "${expectedText}", but got: "${text}"`;
      }
      return 'Expected result not to have text content';
    },
  };
};

/**
 * Check if tool result has image content
 */
const toHaveImageContent: MatcherFunction<[]> = function (received) {
  const result = received as ToolResultWrapper;

  if (typeof result !== 'object' || result === null || !('hasImageContent' in result)) {
    return {
      pass: false,
      message: () => `Expected a ToolResultWrapper object with hasImageContent method`,
    };
  }

  const pass = result.hasImageContent();

  return {
    pass,
    message: () => (pass ? 'Expected result not to have image content' : 'Expected result to have image content'),
  };
};

/**
 * Check if tool result has resource content
 */
const toHaveResourceContent: MatcherFunction<[]> = function (received) {
  const result = received as ToolResultWrapper;

  if (typeof result !== 'object' || result === null || !('hasResourceContent' in result)) {
    return {
      pass: false,
      message: () => `Expected a ToolResultWrapper object with hasResourceContent method`,
    };
  }

  const pass = result.hasResourceContent();

  return {
    pass,
    message: () => (pass ? 'Expected result not to have resource content' : 'Expected result to have resource content'),
  };
};

/**
 * Check that a tool's answer passes its output schema whole: it matches, and parsing drops no
 * key the schema does not declare (which the server would strip, warn about or refuse)
 */
const toPassOutputSchemaWhole: MatcherFunction<[outputSchema: ZodType | ZodRawShape]> = function (
  received,
  outputSchema,
) {
  const schema = outputSchema instanceof z.ZodType ? outputSchema : z.object(outputSchema);
  if (hasTransform(schema)) {
    return {
      pass: false,
      message: () =>
        'toPassOutputSchemaWhole cannot compare keys through a transform (.transform(), z.preprocess(), .pipe()): ' +
        'assert on the parsed answer instead',
    };
  }
  const parsed = schema.safeParse(received);
  if (!parsed.success) {
    const [firstIssue] = parsed.error.issues;
    const location = firstIssue?.path.length ? ` at ${firstIssue.path.join('.')}` : '';
    return {
      pass: false,
      message: () =>
        `Expected the answer to pass its output schema whole, but it does not match its output schema${location}: ${firstIssue?.message}`,
    };
  }

  const droppedKeys = findDroppedKeys(received, parsed.data);
  const pass = droppedKeys.length === 0;

  return {
    pass,
    message: () =>
      pass
        ? 'Expected the answer not to pass its output schema whole'
        : `Expected the answer to pass its output schema whole, but parsing drops keys it does not declare: ${droppedKeys.join(', ')}`,
  };
};

// ═══════════════════════════════════════════════════════════════════
// RESOURCE MATCHERS
// ═══════════════════════════════════════════════════════════════════

/**
 * Check if resources array contains a resource with the given URI
 */
const toContainResource: MatcherFunction<[uri: string]> = function (received, uri) {
  const resources = received as Resource[];

  if (!Array.isArray(resources)) {
    return {
      pass: false,
      message: () => `Expected an array of resources, but received ${typeof received}`,
    };
  }

  const pass = resources.some((r) => r.uri === uri);
  const availableUris = resources.map((r) => r.uri).join(', ');

  return {
    pass,
    message: () =>
      pass
        ? `Expected resources not to contain "${uri}"`
        : `Expected resources to contain "${uri}", but got: [${availableUris}]`,
  };
};

/**
 * Check if resource templates array contains a template with the given URI template
 */
const toContainResourceTemplate: MatcherFunction<[uriTemplate: string]> = function (received, uriTemplate) {
  const templates = received as ResourceTemplate[];

  if (!Array.isArray(templates)) {
    return {
      pass: false,
      message: () => `Expected an array of resource templates, but received ${typeof received}`,
    };
  }

  const pass = templates.some((t) => t.uriTemplate === uriTemplate);
  const availableTemplates = templates.map((t) => t.uriTemplate).join(', ');

  return {
    pass,
    message: () =>
      pass
        ? `Expected templates not to contain "${uriTemplate}"`
        : `Expected templates to contain "${uriTemplate}", but got: [${availableTemplates}]`,
  };
};

/**
 * Check if resource content has a specific MIME type
 */
const toHaveMimeType: MatcherFunction<[mimeType: string]> = function (received, mimeType) {
  const result = received as ResourceContentWrapper;

  if (typeof result !== 'object' || result === null || !('hasMimeType' in result)) {
    return {
      pass: false,
      message: () => `Expected a ResourceContentWrapper object with hasMimeType method`,
    };
  }

  const pass = result.hasMimeType(mimeType);
  const actualMimeType = result.mimeType();

  return {
    pass,
    message: () =>
      pass
        ? `Expected content not to have MIME type "${mimeType}"`
        : `Expected MIME type "${mimeType}", but got "${actualMimeType}"`,
  };
};

// ═══════════════════════════════════════════════════════════════════
// PROMPT MATCHERS
// ═══════════════════════════════════════════════════════════════════

/**
 * Check if prompts array contains a prompt with the given name
 */
const toContainPrompt: MatcherFunction<[name: string]> = function (received, name) {
  const prompts = received as Prompt[];

  if (!Array.isArray(prompts)) {
    return {
      pass: false,
      message: () => `Expected an array of prompts, but received ${typeof received}`,
    };
  }

  const pass = prompts.some((p) => p.name === name);
  const availablePrompts = prompts.map((p) => p.name).join(', ');

  return {
    pass,
    message: () =>
      pass
        ? `Expected prompts not to contain "${name}"`
        : `Expected prompts to contain "${name}", but got: [${availablePrompts}]`,
  };
};

/**
 * Check if prompt result has a specific number of messages
 */
const toHaveMessages: MatcherFunction<[count: number]> = function (received, count) {
  const result = received as PromptResultWrapper;

  if (typeof result !== 'object' || result === null || !('messages' in result)) {
    return {
      pass: false,
      message: () => `Expected a PromptResultWrapper object with messages property`,
    };
  }

  const actualCount = result.messages?.length ?? 0;
  const pass = actualCount === count;

  return {
    pass,
    message: () =>
      pass
        ? `Expected prompt not to have ${count} messages`
        : `Expected prompt to have ${count} messages, but got ${actualCount}`,
  };
};

// ═══════════════════════════════════════════════════════════════════
// PROTOCOL MATCHERS
// ═══════════════════════════════════════════════════════════════════

/**
 * Check if response is valid JSON-RPC 2.0
 * A valid JSON-RPC 2.0 response must have:
 * - jsonrpc: "2.0"
 * - id (matching the request, can be null for notifications)
 * - Either result OR error (but not both)
 */
const toBeValidJsonRpc: MatcherFunction<[]> = function (received) {
  const response = received as Record<string, unknown>;

  if (typeof response !== 'object' || response === null) {
    return {
      pass: false,
      message: () => `Expected an object, but received ${typeof received}`,
    };
  }

  const hasJsonRpc = response['jsonrpc'] === '2.0';
  const hasId = 'id' in response;
  const hasResult = 'result' in response;
  const hasError = 'error' in response;
  const hasExactlyOneResultOrError = (hasResult || hasError) && !(hasResult && hasError);

  const pass = hasJsonRpc && hasId && hasExactlyOneResultOrError;

  return {
    pass,
    message: () => {
      if (pass) {
        return 'Expected response not to be valid JSON-RPC';
      }
      const issues: string[] = [];
      if (!hasJsonRpc) issues.push('missing or invalid "jsonrpc": "2.0"');
      if (!hasId) issues.push('missing "id" field');
      if (!hasExactlyOneResultOrError) {
        if (!hasResult && !hasError) issues.push('missing "result" or "error"');
        else issues.push('cannot have both "result" and "error"');
      }
      return `Expected valid JSON-RPC 2.0 response: ${issues.join(', ')}`;
    },
  };
};

/**
 * Check if JSON-RPC response has a result
 */
const toHaveResult: MatcherFunction<[]> = function (received) {
  const response = received as Record<string, unknown>;

  if (typeof response !== 'object' || response === null) {
    return {
      pass: false,
      message: () => `Expected an object, but received ${typeof received}`,
    };
  }

  const pass = 'result' in response;

  return {
    pass,
    message: () => (pass ? 'Expected response not to have result' : 'Expected response to have result'),
  };
};

/**
 * Check if JSON-RPC response has an error
 */
const toHaveError: MatcherFunction<[]> = function (received) {
  const response = received as Record<string, unknown>;

  if (typeof response !== 'object' || response === null) {
    return {
      pass: false,
      message: () => `Expected an object, but received ${typeof received}`,
    };
  }

  const pass = 'error' in response;

  return {
    pass,
    message: () => (pass ? 'Expected response not to have error' : 'Expected response to have error'),
  };
};

/**
 * Check if JSON-RPC response has a specific error code
 */
const toHaveErrorCode: MatcherFunction<[code: number]> = function (received, code) {
  const response = received as { error?: { code: number } };

  if (typeof response !== 'object' || response === null) {
    return {
      pass: false,
      message: () => `Expected an object, but received ${typeof received}`,
    };
  }

  const actualCode = response.error?.code;
  const pass = actualCode === code;

  return {
    pass,
    message: () =>
      pass
        ? `Expected response not to have error code ${code}`
        : `Expected error code ${code}, but got ${actualCode ?? 'no error'}`,
  };
};

// ═══════════════════════════════════════════════════════════════════
// REPLAY MATCHERS
// ═══════════════════════════════════════════════════════════════════

function isReplayReport(value: unknown): value is ReplayReport {
  const report = value as Partial<ReplayReport> | null;
  return typeof report?.file === 'string' && Array.isArray(report.calls) && Array.isArray(report.differences);
}

/**
 * Check that every call of a replay answered as recorded
 */
const toMatchRecording: MatcherFunction<[]> = function (received) {
  if (!isReplayReport(received)) {
    return { pass: false, message: () => 'Expected the report replaySession() returns' };
  }
  const pass = received.differences.length === 0;
  return { pass, message: () => formatReplayReport(received) };
};

// ═══════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════

/**
 * All MCP matchers as an object for expect.extend()
 */
export const mcpMatchers = {
  // Tool matchers
  toContainTool,
  toBeSuccessful,
  toBeError,
  toHaveTextContent,
  toHaveImageContent,
  toHaveResourceContent,
  toPassOutputSchemaWhole,
  toRequireUpload,

  // Resource matchers
  toContainResource,
  toContainResourceTemplate,
  toHaveMimeType,

  // Prompt matchers
  toContainPrompt,
  toHaveMessages,

  // Protocol matchers
  toBeValidJsonRpc,
  toHaveResult,
  toHaveError,
  toHaveErrorCode,

  // Replay matchers
  toMatchRecording,

  // UI matchers (for testing tool UI responses)
  ...uiMatchers,
};
