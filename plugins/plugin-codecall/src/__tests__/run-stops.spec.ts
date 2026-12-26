import { RunStops, type RunStopsJournal } from '../runs/run-stops';

/** A journal whose running calls the test starts and ends. */
function journalOf(): RunStopsJournal & { start(): void; end(): void; arrive(): void } {
  let running = 0;
  let arrivals = 0;
  let waiters: Array<() => void> = [];
  const change = () => {
    const ready = waiters;
    waiters = [];
    for (const waiter of ready) waiter();
  };
  return {
    running: () => running,
    arrivals: () => arrivals,
    changed: () => new Promise((resolve) => waiters.push(resolve)),
    start() {
      running++;
      arrivals++;
      change();
    },
    end() {
      running--;
      change();
    },
    arrive() {
      arrivals++;
    },
  };
}

const turns = async (count: number) => {
  for (let index = 0; index < count; index++) await new Promise((resolve) => setImmediate(resolve));
};

describe('RunStops', () => {
  it('holds an answer while another call runs, and gives it once that call settled', async () => {
    const journal = journalOf();
    const stops = new RunStops(journal);
    journal.start();
    let released: string | undefined;

    void stops.hold(2, true).then((how) => (released = how));
    await turns(10);
    expect(released).toBeUndefined();

    journal.end();
    await turns(10);
    expect(released).toBe('released');
  });

  it('waits again for a call that reached the host while it waited', async () => {
    const journal = journalOf();
    const stops = new RunStops(journal);
    let released: string | undefined;

    void stops.hold(0, false).then((how) => (released = how));
    await turns(1);
    journal.start();
    await turns(10);
    expect(released).toBeUndefined();
    journal.end();
    await turns(10);
    expect(released).toBe('released');
  });

  it('counts a call whose hooks are asked as running', async () => {
    const stops = new RunStops(journalOf());
    const asked = stops.asked();
    let released: string | undefined;

    void stops.hold(0, true).then((how) => (released = how));
    await turns(10);
    expect(released).toBeUndefined();
    asked();
    await turns(10);
    expect(released).toBe('released');
  });

  it('gives the lowest needs_approval first, and every other held answer moot a turn later', async () => {
    const stops = new RunStops(journalOf());
    const order: string[] = [];

    const answers = [
      stops.hold(4, true).then((how) => order.push(`4:${how}`)),
      stops.hold(1, false).then((how) => order.push(`1:${how}`)),
      stops.hold(2, true).then((how) => order.push(`2:${how}`)),
    ];
    await Promise.all(answers);

    expect(order).toEqual(['2:released', '1:moot', '4:moot']);
    expect(await stops.hold(5, false)).toBe('moot');
  });

  it('names every moot answer to the journal before the run ends: with the answer that stops it, later, and at its end', async () => {
    const named: string[] = [];
    const journal = { ...journalOf(), moot: (callIndex: number) => named.push(`${callIndex}`) };
    const stops = new RunStops(journal);
    const others = [stops.hold(3, true), stops.hold(1, false)];

    await stops.hold(2, true).then(() => named.push('the run stops'));
    await Promise.all([...others, stops.hold(4, false)]);

    expect(named).toEqual(['1', '3', 'the run stops', '4']);

    const ended = new RunStops({ ...journal, running: () => 1 });
    const held = ended.hold(5, true);
    ended.close();
    expect(named.at(-1)).toBe('5');
    await held;
  });

  it('gives every held refusal to the script together when none of them stops the run', async () => {
    const stops = new RunStops(journalOf());

    const answers = await Promise.all([stops.hold(3, false), stops.hold(1, false)]);

    expect(answers).toEqual(['released', 'released']);
    expect(await stops.hold(6, false)).toBe('released');
  });

  it('gives a held answer at its deadline, while a call still runs', async () => {
    const journal = journalOf();
    const stops = new RunStops(journal);
    journal.start();

    const startedAt = Date.now();
    const how = await stops.hold(1, true, startedAt + 50);

    expect(how).toBe('released');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(45);
  });

  it('makes every held answer moot when the run ends, and lets a call allowed meanwhile wait for the stop', async () => {
    const journal = journalOf();
    const stops = new RunStops(journal);
    journal.start();

    const held = stops.hold(1, true);
    stops.close();

    expect(await held).toBe('moot');
    expect(await stops.hold(2, true)).toBe('moot');
    await expect(stops.afterHalt()).resolves.toBeUndefined();
  });

  it('lets a call allowed after a needs_approval went out wait until the next turn, when the halt took effect', async () => {
    const journal = journalOf();
    const stops = new RunStops(journal);
    const lead = stops.hold(1, true);
    const other = stops.hold(2, false);

    expect(await lead).toBe('released');
    let halted = false;
    const waited = stops.afterHalt().then(() => (halted = true));
    for (let microtask = 0; microtask < 5; microtask++) await Promise.resolve();
    expect(halted).toBe(false);

    await waited;
    expect(halted).toBe(true);
    expect(await other).toBe('moot');
  });
});
