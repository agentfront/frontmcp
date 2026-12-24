import type { ElicitationStore } from '../../store/elicitation.store';
import { keepAnswer } from '../keep-answer';

const MINUTE = 60_000;
const answer = { status: 'accept' as const, content: { day: 'Monday' } };

function storeOf(setResolvedResult: () => Promise<void> = async () => undefined) {
  const store = { setResolvedResult: jest.fn(setResolvedResult), deleteResolvedResult: jest.fn(async () => undefined) };
  return { ...store, asStore: store as unknown as ElicitationStore };
}

describe('keepAnswer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('stores the answer again while the run goes on, and deletes it when the run has ended', async () => {
    const { asStore, setResolvedResult, deleteResolvedResult } = storeOf();

    const drop = keepAnswer(asStore, 'q-1', answer, 'session-1');
    await jest.advanceTimersByTimeAsync(11 * MINUTE);
    expect(setResolvedResult).toHaveBeenCalledTimes(11);
    expect(setResolvedResult).toHaveBeenLastCalledWith('q-1', answer, 'session-1');
    expect(deleteResolvedResult).not.toHaveBeenCalled();

    await drop();
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(setResolvedResult).toHaveBeenCalledTimes(11);
    expect(deleteResolvedResult).toHaveBeenCalledWith('q-1');
  });

  it('stores it again a minute later when the store failed', async () => {
    const { asStore, setResolvedResult } = storeOf(() => Promise.reject(new Error('store down')));

    const drop = keepAnswer(asStore, 'q-1', answer, 'session-1');
    await jest.advanceTimersByTimeAsync(2 * MINUTE);

    expect(setResolvedResult).toHaveBeenCalledTimes(2);
    await expect(drop()).resolves.toBeUndefined();
  });

  it('deletes the answer after a store that is still under way', async () => {
    const steps: string[] = [];
    const { asStore, deleteResolvedResult } = storeOf(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      steps.push('stored');
    });
    deleteResolvedResult.mockImplementation(async () => void steps.push('deleted'));

    const drop = keepAnswer(asStore, 'q-1', answer, 'session-1');
    await jest.advanceTimersByTimeAsync(MINUTE);
    const dropped = drop();
    await jest.advanceTimersByTimeAsync(100);
    await dropped;

    expect(steps).toEqual(['stored', 'deleted']);
  });
});
