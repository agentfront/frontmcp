import { internalZ as z } from '@frontmcp/lazy-zod';

import type { FileStorage } from '../../files/file-storage.types';

/** Defaults of `@FrontMcp({ files })`. */
export const FILES_DEFAULTS = {
  maxInlineBytes: 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
  maxFiles: 10,
  uploadTtl: 3600,
  downloadTtl: 3600,
} as const;

/**
 * `@FrontMcp({ files })`: the MCP files extension (`io.modelcontextprotocol/files`, experimental). Tools take files
 * with `fileInput()` and return them with `this.files.offer()`. `true` turns it on with the defaults.
 */
export interface FilesOptions {
  /** Take files out of band (`upload_required`, then the retry). @default true where a storage can issue targets */
  upload?: boolean;
  /** Offer files for download in results. @default true */
  download?: boolean;
  /** The largest total of inline `data` in one call, in bytes; `0` takes no inline files. @default 1048576 */
  maxInlineBytes?: number;
  /** The largest file, in bytes, however it travels; a tool's `maxSize` can only lower it. @default 104857600 */
  maxFileBytes?: number;
  /** The most file arguments in one call. @default 10 */
  maxFiles?: number;
  /** Where uploaded and offered bytes are kept. @default `new MemoryFileStorage()` (this process only) */
  storage?: FileStorage;
  /** Seconds an upload's `requestState`, and its targets and staged bytes, last; twice that for several files. @default 3600 */
  uploadTtl?: number;
  /** Seconds a download target lasts. @default 3600 */
  downloadTtl?: number;
  /**
   * Whether `tools/list` shows tools with file arguments to a request that did not declare the extension.
   * `'show'` (what Claude asks for) or `'hide'` (what the draft recommends). @default 'show'
   */
  toolsList?: 'show' | 'hide';
}

const byteCount = z.number().int().nonnegative();

export const filesOptionsSchema = z.union([
  z.boolean(),
  z.object({
    upload: z.boolean().optional(),
    download: z.boolean().optional(),
    maxInlineBytes: byteCount.optional(),
    maxFileBytes: byteCount.optional(),
    maxFiles: z.number().int().positive().optional(),
    storage: z
      .custom<FileStorage>(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as FileStorage).createUploadTarget === 'function' &&
          typeof (value as FileStorage).readUpload === 'function',
        { message: 'files.storage must implement FileStorage' },
      )
      .optional(),
    uploadTtl: z.number().int().positive().optional(),
    downloadTtl: z.number().int().positive().optional(),
    toolsList: z.enum(['show', 'hide']).optional(),
  }),
]);
