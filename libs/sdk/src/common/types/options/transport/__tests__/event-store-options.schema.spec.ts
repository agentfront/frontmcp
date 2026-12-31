import { transportOptionsSchema } from '../schema';

describe('transport.eventStore', () => {
  it('keeps the sqlite option its provider needs', () => {
    const eventStore = { enabled: true, provider: 'sqlite', sqlite: { path: '/data/events.sqlite' } };

    expect(transportOptionsSchema.parse({ eventStore }).eventStore).toMatchObject(eventStore);
  });
});
