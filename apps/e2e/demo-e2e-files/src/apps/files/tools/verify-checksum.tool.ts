import { fileInput, Tool, ToolContext, type FileInput } from '@frontmcp/sdk';

@Tool({
  name: 'verify_checksum',
  description: 'Stores a file whose SHA-256 the client must send',
  inputSchema: { file: fileInput({ digest: 'required' }) },
  annotations: { title: 'Verify checksum', readOnlyHint: true },
})
export default class VerifyChecksumTool extends ToolContext {
  async execute(input: { file: FileInput }) {
    const file = this.files.get(input.file);
    return { size: file.size, digest: file.digest?.value ?? null };
  }
}
