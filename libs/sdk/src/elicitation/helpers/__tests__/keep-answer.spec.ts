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

  it.each([
    ['rejects', () => Promise.reject(new Error('store down'))],
    [
      'throws',
      () => {
        throw new Error('store down');
      },
    ],
  ])('stores it again a minute later when the store %s', async (_how, failing) => {
    const { asStore, setResolvedResult, deleteResolvedResult } = storeOf();
    setResolvedResult.mockImplementation(failing);

    const drop = keepAnswer(asStore, 'q-1', answer, 'session-1');
    await jest.advanceTimersByTimeAsync(2 * MINUTE);

    expect(setResolvedResult).toHaveBeenCalledTimes(2);
    await expect(drop()).resolves.toBeUndefined();
    expect(deleteResolvedResult).toHaveBeenCalledTimes(1);
  });

  it('has no stores waiting behind a slow one when the run ends', async () => {
    const { asStore, setResolvedResult, deleteResolvedResult } = storeOf(
      () => new Promise((resolve) => setTimeout(resolve, 5 * MINUTE)),
    );

    const drop = keepAnswer(asStore, 'q-1', answer, 'session-1');
    await jest.advanceTimersByTimeAsync(4 * MINUTE);
    const dropped = drop();
    await jest.advanceTimersByTimeAsync(2 * MINUTE);
    await dropped;

    expect(setResolvedResult).toHaveBeenCalledTimes(1);
    expect(deleteResolvedResult).toHaveBeenCalledTimes(1);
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
