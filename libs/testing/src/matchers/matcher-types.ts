/**
 * @file matcher-types.ts
 * @description TypeScript declarations for custom MCP Jest matchers
 *
 * This file extends Jest's expect interface with MCP-specific matchers.
 * Import this file or ensure it's included in your tsconfig to get type checking.
 */

import type { ZodRawShape, ZodType } from '@frontmcp/lazy-zod';

/**
 * Custom MCP matchers for Jest: tool, resource, prompt and protocol results
 */
export interface McpResultMatchers<R = unknown> {
  // ═══════════════════════════════════════════════════════════════════
  // TOOL MATCHERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Check if tools array contains a tool with the given name
   * @param toolName - The name of the tool to find
   *
   * @example
   * ```typescript
   * const tools = await mcp.tools.list();
   * expect(tools).toContainTool('my-tool');
   * ```
   */
  toContainTool(toolName: string): R;

  /**
   * Check if result is successful (not an error)
   *
   * @example
   * ```typescript
   * const result = await mcp.tools.call('my-tool', {});
   * expect(result).toBeSuccessful();
   * ```
   */
  toBeSuccessful(): R;

  /**
   * Check if result is an error, optionally with a specific error code
   * @param expectedCode - A JSON-RPC error code (number), or a FrontMCP error code (string) matched against `_meta.code` of an `isError` result or `data.code` of a JSON-RPC error
   *
   * @example
   * ```typescript
   * const result = await mcp.tools.call('unknown-tool', {});
   * expect(result).toBeError();
   * expect(result).toBeError(-32601); // Method not found
   * expect(await mcp.tools.call('add', { a: 5 })).toBeError('INVALID_INPUT');
   * ```
   */
  toBeError(expectedCode?: number | string): R;

  /**
   * Check that a `tools/call` was answered `upload_required` (the MCP files extension), optionally with a target
   * for exactly these file ids
   *
   * @example
   * ```typescript
   * expect(await mcp.tools.call('save', { file: mcp.files.inputOf({ data: pdf }) })).toRequireUpload(['file-1']);
   * ```
   */
  toRequireUpload(fileIds?: string[]): R;

  /**
   * Check if tool result has text content, optionally containing specific text
   * @param expectedText - Optional text that should be contained in the result
   *
   * @example
   * ```typescript
   * const result = await mcp.tools.call('my-tool', {});
   * expect(result).toHaveTextContent();
   * expect(result).toHaveTextContent('success');
   * ```
   */
  toHaveTextContent(expectedText?: string): R;

  /**
   * Check if tool result has image content
   *
   * @example
   * ```typescript
   * const result = await mcp.tools.call('generate-image', {});
   * expect(result).toHaveImageContent();
   * ```
   */
  toHaveImageContent(): R;

  /**
   * Check if tool result has resource content
   *
   * @example
   * ```typescript
   * const result = await mcp.tools.call('create-file', {});
   * expect(result).toHaveResourceContent();
   * ```
   */
  toHaveResourceContent(): R;

  /**
   * Check that a tool's answer passes its output schema whole: it matches the schema, and parsing
   * drops no key the schema does not declare. The failure message names the undeclared keys, which
   * the server would strip, warn about or refuse, per its `output.undeclaredKeys` policy. A schema with
   * a transform (`.transform()`, `z.preprocess()`, `.pipe()`) cannot be compared key by key and fails.
   * @param outputSchema - The tool's `outputSchema`: a Zod schema or a raw shape
   *
   * @example
   * ```typescript
   * const answer = await tool.execute({ id: 'INV-1' });
   * expect(answer).toPassOutputSchemaWhole(invoiceOutputSchema);
   * ```
   */
  toPassOutputSchemaWhole(outputSchema: ZodType | ZodRawShape): R;

  // ═══════════════════════════════════════════════════════════════════
  // RESOURCE MATCHERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Check if resources array contains a resource with the given URI
   * @param uri - The URI of the resource to find
   *
   * @example
   * ```typescript
   * const resources = await mcp.resources.list();
   * expect(resources).toContainResource('notes://all');
   * ```
   */
  toContainResource(uri: string): R;

  /**
   * Check if resource templates array contains a template with the given URI template
   * @param uriTemplate - The URI template to find
   *
   * @example
   * ```typescript
   * const templates = await mcp.resources.listTemplates();
   * expect(templates).toContainResourceTemplate('notes://note/{id}');
   * ```
   */
  toContainResourceTemplate(uriTemplate: string): R;

  /**
   * Check if resource content has a specific MIME type
   * @param mimeType - The expected MIME type
   *
   * @example
   * ```typescript
   * const content = await mcp.resources.read('notes://all');
   * expect(content).toHaveMimeType('application/json');
   * ```
   */
  toHaveMimeType(mimeType: string): R;

  // ═══════════════════════════════════════════════════════════════════
  // PROMPT MATCHERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Check if prompts array contains a prompt with the given name
   * @param name - The name of the prompt to find
   *
   * @example
   * ```typescript
   * const prompts = await mcp.prompts.list();
   * expect(prompts).toContainPrompt('summarize');
   * ```
   */
  toContainPrompt(name: string): R;

  /**
   * Check if prompt result has a specific number of messages
   * @param count - The expected number of messages
   *
   * @example
   * ```typescript
   * const result = await mcp.prompts.get('summarize', {});
   * expect(result).toHaveMessages(2);
   * ```
   */
  toHaveMessages(count: number): R;

  // ═══════════════════════════════════════════════════════════════════
  // PROTOCOL MATCHERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Check if response is valid JSON-RPC 2.0
   *
   * @example
   * ```typescript
   * const response = await mcp.raw.request({ ... });
   * expect(response).toBeValidJsonRpc();
   * ```
   */
  toBeValidJsonRpc(): R;

  /**
   * Check if JSON-RPC response has a result
   *
   * @example
   * ```typescript
   * const response = await mcp.raw.request({ ... });
   * expect(response).toHaveResult();
   * ```
   */
  toHaveResult(): R;

  /**
   * Check if JSON-RPC response has an error
   *
   * @example
   * ```typescript
   * const response = await mcp.raw.request({ method: 'unknown' });
   * expect(response).toHaveError();
   * ```
   */
  toHaveError(): R;

  /**
   * Check if JSON-RPC response has a specific error code
   * @param code - The expected JSON-RPC error code
   *
   * @example
   * ```typescript
   * const response = await mcp.raw.request({ method: 'unknown' });
   * expect(response).toHaveErrorCode(-32601);
   * ```
   */
  toHaveErrorCode(code: number): R;

  // ═══════════════════════════════════════════════════════════════════
  // REPLAY MATCHERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Check that every call of a replay answered as recorded; the failure names each call that differs, and how
   *
   * @example
   * ```typescript
   * const report = await replaySession('calls.jsonl', server, { ignore: ['**.generatedAt'] });
   * expect(report).toMatchRecording();
   * ```
   */
  toMatchRecording(): R;
}

/**
 * Custom MCP matchers for Jest: rendered tool UI
 */
export interface McpUiMatchers<R = unknown> {
  // ═══════════════════════════════════════════════════════════════════
  // UI MATCHERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Check if tool result has rendered HTML in _meta['ui/html'].
   * Fails if the HTML is the mdx-fallback (escaped raw content).
   *
   * @example
   * ```typescript
   * const result = await mcp.tools.call('get_weather', { location: 'London' });
   * expect(result).toHaveRenderedHtml();
   * ```
   */
  toHaveRenderedHtml(): R;

  /**
   * Check if HTML contains a specific HTML element tag.
   * @param tag - The HTML tag name to look for (e.g., 'div', 'h1', 'span')
   *
   * @example
   * ```typescript
   * expect(result).toContainHtmlElement('div');
   * expect(result).toContainHtmlElement('h1');
   * ```
   */
  toContainHtmlElement(tag: string): R;

  /**
   * Check if a bound value from tool output appears in the rendered HTML.
   * @param value - The value to look for (string or number)
   *
   * @example
   * ```typescript
   * const output = result.json();
   * expect(result).toContainBoundValue(output.location);
   * expect(result).toContainBoundValue(output.temperature);
   * ```
   */
  toContainBoundValue(value: string | number): R;

  /**
   * Check if HTML is XSS-safe (no script tags, event handlers, or javascript: URIs).
   *
   * @example
   * ```typescript
   * expect(result).toBeXssSafe();
   * ```
   */
  toBeXssSafe(): R;

  /**
   * Check if tool result has widget metadata (ui/resourceUri).
   *
   * @example
   * ```typescript
   * expect(result).toHaveWidgetMetadata();
   * ```
   */
  toHaveWidgetMetadata(): R;

  /**
   * Check if HTML has a specific CSS class.
   * @param className - The CSS class name to look for
   *
   * @example
   * ```typescript
   * expect(result).toHaveCssClass('weather-card');
   * ```
   */
  toHaveCssClass(className: string): R;

  /**
   * Check that HTML does NOT contain specific content (useful for fallback checks).
   * @param content - The content that should NOT be in the HTML
   *
   * @example
   * ```typescript
   * expect(result).toNotContainRawContent('mdx-fallback');
   * expect(result).toNotContainRawContent('<Alert'); // Custom component should be rendered
   * ```
   */
  toNotContainRawContent(content: string): R;

  /**
   * Check if HTML has proper structure (not just escaped text).
   *
   * @example
   * ```typescript
   * expect(result).toHaveProperHtmlStructure();
   * ```
   */
  toHaveProperHtmlStructure(): R;
}

/**
 * Custom MCP matchers for Jest
 */
export interface McpMatchers<R = unknown> extends McpResultMatchers<R>, McpUiMatchers<R> {}

// ═══════════════════════════════════════════════════════════════════
// JEST TYPE AUGMENTATION
// ═══════════════════════════════════════════════════════════════════

/* eslint-disable @typescript-eslint/no-namespace */

declare global {
  namespace jest {
    // Extend expect matchers
    interface Matchers<R> extends McpResultMatchers<R>, McpUiMatchers<R> {}

    // Extend asymmetric matchers (for expect.toContainTool etc.)
    interface Expect extends McpResultMatchers<void>, McpUiMatchers<void> {}

    // Extend inverse matchers (for expect.not.toContainTool etc.)
    interface InverseAsymmetricMatchers extends McpResultMatchers<void>, McpUiMatchers<void> {}
  }
}
/* eslint-enable @typescript-eslint/no-namespace */

// This export is needed to make this a module
export {};
