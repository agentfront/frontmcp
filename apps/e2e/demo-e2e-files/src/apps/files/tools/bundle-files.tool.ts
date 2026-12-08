import { fileInput, Tool, ToolContext, z, type FileInput } from '@frontmcp/sdk';

@Tool({
  name: 'bundle_files',
  description: 'Lists the files it was given, with their sizes',
  inputSchema: { files: z.array(fileInput()), note: fileInput().optional() },
  annotations: { title: 'Bundle files', readOnlyHint: true },
})
export default class BundleFilesTool extends ToolContext {
  async execute(input: { files: FileInput[]; note?: FileInput }) {
    const files = await Promise.all(
      this.files
        .list()
        .map(async (file) => ({ id: file.id, name: file.name ?? null, size: (await file.bytes()).byteLength })),
    );
    return { count: input.files.length, hasNote: input.note !== undefined, files };
  }
}
