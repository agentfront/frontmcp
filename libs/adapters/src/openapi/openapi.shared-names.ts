/** Operations whose tools would have the same name: one of them has it, and the names of the others end in a hash. */
import { type McpOpenAPITool } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

import { shortened } from './openapi.names';
import type { OpenApiAdapterOptions } from './openapi.types';

/** How long the generator lets a tool name be: `maxToolNameLength`, where it is 1 or more, up to what MCP takes. */
const DEFAULT_NAME_LENGTH = 64;
const MAX_NAME_LENGTH = 128;

/**
 * A line for each key of a per-tool option that is such a name. The first operation by path and method has it, wherever
 * it stands in the document, so what is set for the key moves to another operation when one is added before it.
 *
 * @param generated - The tools as the generator names them
 * @param renamed - The same tools after `toolTransforms`, by whose names the other options are read
 */
export function linesOfSharedNames(
  generated: readonly McpOpenAPITool[],
  renamed: readonly McpOpenAPITool[],
  options: OpenApiAdapterOptions,
): string[] {
  const { toolTransforms, inputTransforms, schemaTransforms, dataTransforms } = options;
  const byGeneratedName = { toolTransforms: toolTransforms?.perTool };
  const byFinalName = {
    inputTransforms: inputTransforms?.perTool,
    'schemaTransforms.input': schemaTransforms?.input?.perTool,
    'schemaTransforms.output': schemaTransforms?.output?.perTool,
    'dataTransforms.preToolTransforms': dataTransforms?.preToolTransforms?.perTool,
    'dataTransforms.postToolTransforms': dataTransforms?.postToolTransforms?.perTool,
  };
  const maxLength = options.generateOptions?.maxToolNameLength;

  const lineOf = (index: number, tools: readonly McpOpenAPITool[], rules: Record<string, object | undefined>) => {
    const tool = tools[index];
    const keyed = Object.entries(rules).filter(([, perTool]) => perTool && Object.hasOwn(perTool, tool.name));
    if (keyed.length === 0) return [];

    const { name } = generated[index];
    const others = tools.filter((other, at) => {
      const { name: hashed, metadata } = generated[at];
      return (
        // An operation can have such a name as its own `operationId`
        metadata.operationId !== hashed &&
        hashed === nameWhenTaken(name, generated[at], maxLength) &&
        // An option can add a prefix to both names, or make them of something else, such as the path
        other.name.replace(hashed, () => name) === tool.name
      );
    });
    if (others.length === 0) return [];

    const shown = others.slice(0, 5).map((other) => `${operationOf(other)} is '${other.name}'`);
    const more = others.length > 5 ? `, and ${others.length - 5} more` : '';
    return [
      escapeControlCharacters(
        `${others.length + 1} operations of the spec share the tool name '${tool.name}', a key of ` +
          `${keyed.map(([option]) => `${option}.perTool`).join(', ')}. What is set for it applies only to ` +
          `${operationOf(tool)}, the first by path and method: ${shown.join(', ')}${more}. ` +
          'Give these operations an operationId of their own and use the name the tool gets from it as the key',
      ),
    ];
  };

  const isRenamed = generated.some(({ name }, index) => renamed[index].name !== name);
  return generated.flatMap((_tool, index) =>
    !isRenamed
      ? lineOf(index, generated, { ...byGeneratedName, ...byFinalName })
      : [...lineOf(index, generated, byGeneratedName), ...lineOf(index, renamed, byFinalName)],
  );
}

function operationOf({ metadata }: McpOpenAPITool): string {
  return `${metadata.method.toUpperCase()} ${shortened(metadata.path)}`;
}

/** The name mcp-from-openapi gives the tool of an operation when an earlier one has `name`. */
function nameWhenTaken(name: string, { metadata }: McpOpenAPITool, maxLength = DEFAULT_NAME_LENGTH): string {
  const withHash = `${name}_${hashOf(`${metadata.method} ${metadata.path}`)}`;
  const length = Math.min(maxLength >= 1 ? maxLength : DEFAULT_NAME_LENGTH, MAX_NAME_LENGTH);
  if (withHash.length <= length) return withHash;
  return length < 13 ? hashOf(withHash).slice(0, length) : `${withHash.slice(0, length - 9)}_${hashOf(withHash)}`;
}

/** The 32-bit FNV-1a hash of a text, as eight hexadecimal digits. */
function hashOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
