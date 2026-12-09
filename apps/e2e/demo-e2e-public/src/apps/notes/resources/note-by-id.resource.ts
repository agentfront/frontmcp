import { ResourceContext, ResourceTemplate } from '@frontmcp/sdk';

import { notesStore } from '../data/notes.store';

@ResourceTemplate({
  uriTemplate: 'note://{id}',
  name: 'Note',
  description: 'One note, by its id',
  mimeType: 'application/json',
})
export default class NoteByIdResource extends ResourceContext<{ id: string }> {
  async execute(uri: string, params: { id: string }) {
    const note = notesStore.getAll().find((candidate) => candidate.id === params.id);
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(note ?? null) }] };
  }
}
