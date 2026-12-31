import { readTokenAnswer } from '../token-answer';

describe('readTokenAnswer()', () => {
  it('reads the JSON object of an answer', async () => {
    await expect(readTokenAnswer(new Response('{"access_token":"a"}'))).resolves.toEqual({ access_token: 'a' });
  });

  it.each(['', 'Bad gateway', 'null', '[1]', '"text"'])('reads %j as an empty object', async (body) => {
    await expect(readTokenAnswer(new Response(body))).resolves.toEqual({});
  });

  it('reads up to 16 MiB', async () => {
    const answer = (bytes: number) => new Response('{"a":1}', { headers: { 'content-length': String(bytes) } });

    await expect(readTokenAnswer(answer(16 * 1024 * 1024))).resolves.toEqual({ a: 1 });
    await expect(readTokenAnswer(answer(16 * 1024 * 1024 + 1))).resolves.toEqual({});
  });

  it('fails with the timeout when the answer reaches its time limit', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const body = new ReadableStream({ start: (controller) => controller.error(timeout) });

    await expect(readTokenAnswer(new Response(body))).rejects.toBe(timeout);
  });
});
