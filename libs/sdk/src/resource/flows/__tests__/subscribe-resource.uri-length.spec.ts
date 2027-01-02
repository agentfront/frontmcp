import { App, LogLevel, ResourceContext, ResourceTemplate } from '../../../common';
import type { DirectClient } from '../../../direct/client.types';
import { connect } from '../../../direct/connect';
import { MAX_SUBSCRIBED_URI_LENGTH } from '../../../notification/notification.service';

@ResourceTemplate({ name: 'note', uriTemplate: 'notes://{id}' })
class NoteResource extends ResourceContext<{ id: string }> {
  async execute() {
    return 'a note';
  }
}

@App({ id: 'notes', name: 'Notes', resources: [NoteResource] })
class NotesApp {}

/** A URI of the template with this many characters. */
const uriOf = (length: number) => 'notes://'.padEnd(length, 'a');

describe('resources/subscribe and the length of a URI', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'notes', version: '1.0.0' },
      apps: [NotesApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(() => client.close());

  it('takes a URI of the longest length', async () => {
    await expect(client.subscribeResource(uriOf(MAX_SUBSCRIBED_URI_LENGTH))).resolves.toBeUndefined();
  });

  it('refuses a longer one, and says the maximum', async () => {
    await expect(client.subscribeResource(uriOf(MAX_SUBSCRIBED_URI_LENGTH + 1))).rejects.toThrow(
      'A subscribed resource URI has at most 4096 characters',
    );
  });
});
