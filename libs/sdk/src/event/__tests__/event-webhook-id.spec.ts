/** The `webhook-id` of an event message: the same when the event is queued again, and telling nothing of the event. */
import { eventWebhookIds } from '../delivery/event-webhook-id';

const SECRET = 'a-secret-for-specs';
const subscription = { id: 'sub_0001', createdAt: 1 };

describe('eventWebhookIds', () => {
  const idOf = eventWebhookIds(SECRET);

  it('gives one event one id, in each instance of a server', () => {
    const id = idOf(subscription, 'evt_1');

    expect(id).toMatch(/^msg_[A-Za-z0-9_-]{24}$/);
    expect(idOf(subscription, 'evt_1')).toBe(id);
    expect(eventWebhookIds(SECRET)(subscription, 'evt_1')).toBe(id);
  });

  it('gives another event, another subscription, and one stored anew under the same id, another one', () => {
    const ids = [
      idOf(subscription, 'evt_1'),
      idOf(subscription, 'evt_2'),
      idOf({ ...subscription, id: 'sub_0002' }, 'evt_1'),
      idOf({ ...subscription, createdAt: 2 }, 'evt_1'),
    ];

    expect(new Set(ids).size).toBe(4);
  });

  it('depends on the secret, and without one on a key of its own', () => {
    const ids = [SECRET, 'another-secret', undefined, undefined].map((secret) =>
      eventWebhookIds(secret)(subscription, 'evt_1'),
    );

    expect(new Set(ids).size).toBe(4);
  });

  it('is header-safe whatever the event is called', () => {
    expect(idOf(subscription, 'order "1"\r\nx-injected: ü')).toMatch(/^msg_[A-Za-z0-9_-]{24}$/);
  });
});
