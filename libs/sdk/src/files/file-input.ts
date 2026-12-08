/** `fileInput()`: a file argument of the MCP files extension (`io.modelcontextprotocol/files`, experimental). */
import { eagerZ, type ZodType } from '@frontmcp/lazy-zod';
import { FILE_INPUT_KEYWORD, type FileInput } from '@frontmcp/protocol';

import { assertFileInputOptions, descriptorOf, MAX_FILE_ID_LENGTH, type FileInputOptions } from './file-schema';

/**
 * A file argument, in one line: the `FileInput` object the extension defines, marked with `x-mcp-file`.
 * Read its bytes in `execute()` with `this.files.get(input.file)`.
 *
 * @example
 * ```typescript
 * @Tool({
 *   name: 'save_to_folder',
 *   inputSchema: { folderId: z.string(), file: fileInput({ accept: ['application/pdf'], maxSize: 50 * 1024 * 1024 }) },
 * })
 * ```
 */
export function fileInput(options: FileInputOptions = {}): ZodType<FileInput> {
  assertFileInputOptions(options);
  const digest = eagerZ.object({ algorithm: eagerZ.literal('sha-256'), value: eagerZ.string() });
  const schema = eagerZ.object({
    id: eagerZ.string().min(1).max(MAX_FILE_ID_LENGTH),
    name: eagerZ.string().optional(),
    mimeType: eagerZ.string(),
    size: eagerZ.number().int().min(0),
    digest: options.digest === 'required' ? digest : digest.optional(),
    data: eagerZ.string().optional(),
  });
  const described = options.description ? schema.describe(options.description) : schema;
  return described.meta({ [FILE_INPUT_KEYWORD]: descriptorOf(options) }) as unknown as ZodType<FileInput>;
}
