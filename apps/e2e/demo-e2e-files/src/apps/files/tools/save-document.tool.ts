import { fileInput, Tool, ToolContext, z, type FileInput } from '@frontmcp/sdk';

import { recordRun } from '../runs';

@Tool({
  name: 'save_document',
  description: 'Saves a PDF of up to 1 MiB to a folder',
  inputSchema: {
    folder: z.string(),
    file: fileInput({ accept: ['application/pdf'], maxSize: 1024 * 1024, description: 'A PDF of up to 1 MiB' }),
  },
  annotations: { title: 'Save document', readOnlyHint: false, destructiveHint: true },
})
export default class SaveDocumentTool extends ToolContext {
  async execute(input: { folder: string; file: FileInput }) {
    const file = this.files.get(input.file);
    const bytes = await file.bytes();
    return {
      folder: input.folder,
      name: file.name ?? null,
      size: bytes.byteLength,
      digest: file.digest?.value ?? null,
      header: new TextDecoder().decode(bytes.subarray(0, 5)),
      run: recordRun('save_document'),
    };
  }
}
