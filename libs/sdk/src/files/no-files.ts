import { FileRefusedError } from '../errors/files.errors';
import type { FileOffer, OfferedFile, ToolFiles } from './tool-files.types';

/** `this.files` of a call without files: the server has no `files` option, or the tool takes no file argument. */
export const NO_FILES: ToolFiles = {
  get(): never {
    throw new FileRefusedError(
      'This call passed no file: the tool has no fileInput() argument, or the server has no `files` option',
      'FILES_NOT_ACCEPTED',
    );
  },
  list: () => [],
  canOffer: false,
  offer: async (file: FileOffer): Promise<OfferedFile> => ({
    delivered: false,
    name: file.name,
    size: typeof file.data === 'string' ? new TextEncoder().encode(file.data).byteLength : file.data.byteLength,
  }),
  requireDownload(): never {
    throw new FileRefusedError('This server offers no downloads: set `files` in @FrontMcp', 'FILES_NOT_ACCEPTED');
  },
};
