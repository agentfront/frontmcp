/** For the test servers: each SIGUSR2 moves this process a minute ahead, so that no test waits for a time limit. */
const RealDate = Date;
let aheadMs = 0;

class TestDate extends RealDate {
  constructor(...args: [] | ConstructorParameters<DateConstructor>) {
    if (args.length === 0) super(TestDate.now());
    else super(...args);
  }

  static override now(): number {
    return RealDate.now() + aheadMs;
  }
}

globalThis.Date = TestDate as DateConstructor;
process.on('SIGUSR2', () => {
  aheadMs += 60_000;
  console.log(`test clock ${aheadMs} ms ahead`);
});
