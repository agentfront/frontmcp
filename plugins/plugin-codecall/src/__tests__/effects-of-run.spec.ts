import { EffectsOfRun, whatRan, type EffectsSoFar } from '../review/effects-of-run';

describe('EffectsOfRun', () => {
  const runWith = ({ ran = [], started = [] }: { ran?: string[]; started?: string[] }) => {
    const calls = { ran, started, calledOff: [] as string[] };
    return { calls, effects: new EffectsOfRun(() => calls) };
  };
  const advice = (soFar: EffectsSoFar, unfinished: string) =>
    `${whatRan(soFar) || 'Nothing ran'}; send the rest${unfinished}`;

  it('says a sentence again as the calls stand then, wherever a text has it', () => {
    const { calls, effects } = runWith({ ran: [], started: ['mail.send'] });
    const said = effects.say(advice);
    expect(said).toBe('mail.send already started; send the rest');
    calls.ran.push(...calls.started.splice(0));

    expect(effects.sayAgain(`2 calls failed: [1] ${said} [2] ${said}`, 'Still under way: call 3')).toBe(
      '2 calls failed: [1] mail.send already ran; send the rest. Still under way: call 3 ' +
        '[2] mail.send already ran; send the rest. Still under way: call 3',
    );
    expect(effects.sayAgain('No printer')).toBe('No printer');
    expect([effects.isSaidIn(`Tool failed: ${said}`), effects.isSaidIn('No printer')]).toEqual([true, false]);
  });

  it('says each sentence of a text once, also one that begins as another does', () => {
    const { calls, effects } = runWith({ ran: ['mail.send'], started: [] });
    const short = effects.say(advice);
    const long = effects.say((soFar, unfinished) => `${advice(soFar, '')} later${unfinished}`);
    calls.ran.push('orders.void');

    expect(effects.sayAgain(`${long} | ${short}`, 'End')).toBe(
      'mail.send, orders.void already ran; send the rest later. End | ' +
        'mail.send, orders.void already ran; send the rest. End',
    );
  });

  it('counts a call the run called off as made, and does not say that it did anything', () => {
    const { calls, effects } = runWith({ started: ['mail.send'] });
    const said = effects.say(advice);
    calls.calledOff.push(...calls.started.splice(0));

    expect(effects.any()).toBe(true);
    expect(effects.sayAgain(said)).toBe('Nothing ran; send the rest');
    expect([runWith({ ran: ['mail.send'] }).effects.any(), new EffectsOfRun().any()]).toEqual([true, false]);
  });

  it('names what ran apart from what started, the first ten tools of each', () => {
    const tools = Array.from({ length: 12 }, (_, index) => `t${index + 1}`);

    expect(whatRan({ ran: tools, started: ['mail.send'], calledOff: ['orders.void'] })).toBe(
      't1, t2, t3, t4, t5, t6, t7, t8, t9, t10 and 2 more already ran and mail.send already started',
    );
    expect(whatRan({ ran: [], started: [], calledOff: ['orders.void'] })).toBe('');
  });
});
