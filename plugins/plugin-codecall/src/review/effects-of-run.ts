import type { JournaledCall } from './create-run-review';

/** The tools with effects a run called so far, by name, in the order it first did. */
export interface EffectsSoFar {
  /** Those a call of which ended after it reached its tool. */
  ran: readonly string[];
  /** The others: a call of each has not ended, and may act. */
  started: readonly string[];
  /** The tools of which no call ran, as the run ended before any got there (see the journal's `callOff()`). */
  calledOff: readonly string[];
}

/** What is said of a run's calls; it ends with `unfinished`, what is told of those that had not ended as the run did. */
type CallsSentence = (effects: EffectsSoFar, unfinished: string) => string;

const NO_EFFECTS: EffectsSoFar = { ran: [], started: [], calledOff: [] };

/** How many tools a list names: a sentence with two of them stays within the length Enclave accepts for a finding's text. */
const MAX_NAMED_TOOLS = 10;

function namesInShort(tools: readonly string[]): string {
  const more = tools.length - MAX_NAMED_TOOLS;
  return `${tools.slice(0, MAX_NAMED_TOOLS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Whether a tool with effects was called at all, also when the run ended before that call got to its tool. */
export function anyCalled({ ran, started, calledOff }: EffectsSoFar): boolean {
  return ran.length + started.length + calledOff.length > 0;
}

/** What the calls did: `orders.refund already ran and mail.send already started`. Empty when none did anything. */
export function whatRan({ ran, started }: EffectsSoFar): string {
  const did: string[] = [];
  if (ran.length > 0) did.push(`${namesInShort(ran)} already ran`);
  if (started.length > 0) did.push(`${namesInShort(started)} already started`);
  return did.join(' and ');
}

/**
 * The effects of one run, and what its findings and refusals say of them. The run's other calls go on once a finding is
 * noted, so what it says is said again, as the calls stand then, when the run's answer is written.
 */
export class EffectsOfRun {
  private readonly said = new Map<string, CallsSentence>();

  constructor(private readonly soFar: (starting?: JournaledCall) => EffectsSoFar = () => NO_EFFECTS) {}

  /** Whether the run called a tool with effects (see {@link anyCalled}), besides with the call that is `starting`. */
  any(starting?: JournaledCall): boolean {
    return anyCalled(this.soFar(starting));
  }

  /** `sentence` as the calls stand now, without the one that is `starting`. */
  say(sentence: CallsSentence, starting?: JournaledCall): string {
    const text = sentence(this.soFar(starting), '');
    this.said.set(text, sentence);
    return text;
  }

  /** Whether `text` has something {@link say} said. */
  isSaidIn(text: string): boolean {
    return this.saidIn(text).length > 0;
  }

  /** `text` with all of it that {@link say} said as the calls stand now, and what is told of the `unfinished` ones. */
  sayAgain(text: string, unfinished = ''): string {
    const effects = this.soFar();
    const ending = unfinished && `. ${unfinished}`;
    const again = (part: string, [said, ...others]: Array<[string, CallsSentence]>): string => {
      if (!said) return part;
      const [before, sentence] = said;
      return part
        .split(before)
        .map((rest) => again(rest, others))
        .join(sentence(effects, ending));
    };
    return again(text, this.saidIn(text));
  }

  /** What {@link say} said that `text` has, the longest first: one can begin as another does. */
  private saidIn(text: string): Array<[string, CallsSentence]> {
    return [...this.said].filter(([said]) => text.includes(said)).sort(([left], [right]) => right.length - left.length);
  }
}
