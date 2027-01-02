import { EventBuffer } from '../poll/event-buffer';

const NOW = 1_800_000_000_000;

function occurrence(name: string, id: string) {
  return { eventId: id, name, timestamp: new Date(NOW).toISOString(), data: { id } };
}

function idsOf(read: { events: Array<{ occurrence: { eventId: string } }> }): string[] {
  return read.events.map((buffered) => buffered.occurrence.eventId);
}

describe('EventBuffer', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('reads the occurrences of an event published after a cursor, in order', () => {
    const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    const start = buffer.currentCursor();
    buffer.append(occurrence('order.created', 'evt_1'));
    buffer.append(occurrence('order.shipped', 'evt_2'));
    const middle = buffer.currentCursor();
    buffer.append(occurrence('order.created', 'evt_3'));

    expect(idsOf(buffer.read('order.created', start))).toEqual(['evt_1', 'evt_3']);
    expect(idsOf(buffer.read('order.created', middle))).toEqual(['evt_3']);
    expect(buffer.read('order.created', buffer.currentCursor())).toEqual({ events: [], truncated: false });
    expect(buffer.read('order.refunded', start)).toEqual({ events: [], truncated: false });
  });

  it('keeps who an occurrence is for, and when it was published', () => {
    const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    const start = buffer.currentCursor();

    const kept = buffer.append(occurrence('order.created', 'evt_1'), { roles: { any: ['admin'] } }, 'sub_0001');

    expect(kept).toEqual({
      sequence: 1,
      publishedAt: NOW,
      occurrence: occurrence('order.created', 'evt_1'),
      audience: { roles: { any: ['admin'] } },
      subscriptionId: 'sub_0001',
    });
    expect(buffer.read('order.created', start).events).toEqual([kept]);
  });

  it('gives a cursor for each position, of the shape <bootId>.<sequence>', () => {
    const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    const first = buffer.append(occurrence('order.created', 'evt_1'));
    buffer.append(occurrence('order.created', 'evt_2'));

    expect(buffer.currentCursor()).toMatch(/^[0-9a-f]{32}\.2$/);
    expect(idsOf(buffer.read('order.created', buffer.cursorAt(first.sequence)))).toEqual(['evt_2']);
  });

  it('drops the oldest occurrences of an event past maxEvents, and reads a cursor before them as a gap', () => {
    const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 2 });
    const start = buffer.currentCursor();
    buffer.append(occurrence('order.created', 'evt_1'));
    const afterFirst = buffer.currentCursor();
    buffer.append(occurrence('order.created', 'evt_2'));
    buffer.append(occurrence('order.shipped', 'evt_other'));
    buffer.append(occurrence('order.created', 'evt_3'));

    const fromStart = buffer.read('order.created', start);

    expect(idsOf(fromStart)).toEqual(['evt_2', 'evt_3']);
    expect(fromStart.truncated).toBe(true);
    expect(buffer.read('order.created', afterFirst)).toMatchObject({ truncated: false });
    expect(buffer.read('order.shipped', start).truncated).toBe(false);
  });

  describe('between publishers and tenants', () => {
    const reader = (tenantId?: string) => ({
      sub: 'ada',
      tenantId,
      roles: [],
      permissions: [],
      scopes: [],
      claims: {},
    });

    it('drops the occurrences of the publisher that holds the most of a full buffer', () => {
      const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 3 });
      const start = buffer.currentCursor();
      buffer.append(occurrence('order.created', 'amy_1'), undefined, undefined, 'amy');
      for (const id of ['gus_1', 'gus_2', 'gus_3', 'gus_4']) {
        buffer.append(occurrence('order.created', id), undefined, undefined, 'gus');
      }

      expect(idsOf(buffer.read('order.created', start))).toEqual(['amy_1', 'gus_3', 'gus_4']);
    });

    it('counts a publisher once for all its audiences, and drops from the one with the most', () => {
      const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 5 });
      const start = buffer.currentCursor();
      const publish = (id: string, tenantId: string, publisher?: string) =>
        buffer.append(occurrence('order.created', id), { tenantId }, undefined, publisher);
      for (const id of ['acme_1', 'acme_2']) publish(id, 'acme', 'tenant:acme');
      publish('server_1', 'globex');
      for (const id of ['server_2', 'server_3', 'server_4']) publish(id, 'initech');

      expect(idsOf(buffer.read('order.created', start))).toEqual([
        'acme_1',
        'acme_2',
        'server_1',
        'server_3',
        'server_4',
      ]);
    });

    it('finds the publisher with the most among many publishers that share their audiences', () => {
      const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 2001 });
      const start = buffer.currentCursor();
      const publish = (id: string, tenantId: string, publisher: string) =>
        buffer.append(occurrence('order.created', id), { tenantId }, undefined, publisher);
      for (let i = 0; i < 1000; i++) publish(`job_${i}`, `t${i}`, 'job');
      for (let i = 0; i < 1000; i++) publish(`own_${i}`, `t${i}`, `tenant:t${i}`);
      // The job's share for t7 is its largest, so the older of the two goes first, then its oldest of all
      publish('job_more', 't7', 'job');
      for (const id of ['late_1', 'late_2']) publish(id, 't7', 'tenant:t7');

      const kept = idsOf(buffer.read('order.created', start));
      expect(kept).toHaveLength(2001);
      expect(Array.from({ length: 1000 }, (_, i) => `job_${i}`).filter((id) => !kept.includes(id))).toEqual([
        'job_0',
        'job_7',
      ]);
    });

    it('drops the oldest occurrence when several hold as many', () => {
      const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 2 });
      const start = buffer.currentCursor();
      for (const tenantId of ['acme', 'globex', 'initech']) {
        buffer.append(occurrence('order.created', tenantId), { tenantId });
      }

      expect(idsOf(buffer.read('order.created', start))).toEqual(['globex', 'initech']);
    });

    it('reports a gap to the readers of the tenant whose occurrences were dropped', () => {
      const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 2 });
      const start = buffer.currentCursor();
      for (const id of ['1', '2', '3'])
        buffer.append(occurrence('order.created', id), { tenantId: ['globex', 'acme'] });

      expect(buffer.read('order.created', start, reader('globex')).truncated).toBe(true);
      expect(buffer.read('order.created', start, reader('initech')).truncated).toBe(false);
      expect(buffer.read('order.created', start, reader()).truncated).toBe(false);
      expect(buffer.read('order.created', start).truncated).toBe(true);
    });

    it('remembers a limited number of tenants that hold nothing anymore, then reports their gaps to every reader', () => {
      const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 1 });
      const start = buffer.currentCursor();
      const publish = (count: number) => {
        for (let i = 0; i < count; i++) buffer.append(occurrence('order.created', `${i}`), { tenantId: `t${i}` });
      };
      publish(1001);
      expect(buffer.read('order.created', start, reader('other')).truncated).toBe(false);
      publish(1002);
      expect(buffer.read('order.created', start, reader('other')).truncated).toBe(true);
      expect(buffer.read('order.created', start).events).toHaveLength(1);
    });
  });

  it('drops occurrences older than maxAgeMs, at a read as well as at an append', () => {
    const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    const start = buffer.currentCursor();
    buffer.append(occurrence('order.created', 'evt_1'));
    jest.advanceTimersByTime(30_000);
    buffer.append(occurrence('order.created', 'evt_2'));
    const afterSecond = buffer.currentCursor();
    jest.advanceTimersByTime(30_001);

    const fromStart = buffer.read('order.created', start);

    expect(idsOf(fromStart)).toEqual(['evt_2']);
    expect(fromStart.truncated).toBe(true);

    jest.advanceTimersByTime(30_000);
    buffer.append(occurrence('order.created', 'evt_3'));
    expect(idsOf(buffer.read('order.created', afterSecond))).toEqual(['evt_3']);
    expect(buffer.read('order.created', afterSecond).truncated).toBe(false);
  });

  it.each([
    ['a cursor of another process', '0123456789abcdef0123456789abcdef.1'],
    ['a cursor that is not one', 'not a cursor'],
    ['an empty cursor', ''],
    ['a position that is not a whole number', 'BOOT.1.5'],
    ['a negative position', 'BOOT.-1'],
    ['a position written another way', 'BOOT.01'],
    ['a position this process has not reached', 'BOOT.99'],
  ])('reads %s as a gap, with nothing to replay', (_label, cursor) => {
    const buffer = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    buffer.append(occurrence('order.created', 'evt_1'));
    const bootId = buffer.currentCursor().split('.')[0];

    expect(buffer.read('order.created', cursor.replace('BOOT', bootId))).toEqual({ events: [], truncated: true });
  });

  it('gives two buffers cursors the other cannot place', () => {
    const one = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    const other = new EventBuffer({ maxAgeMs: 60_000, maxEvents: 10 });
    one.append(occurrence('order.created', 'evt_1'));
    other.append(occurrence('order.created', 'evt_2'));

    expect(other.read('order.created', one.cursorAt(0)).truncated).toBe(true);
  });
});
