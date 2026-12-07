import { Headers, NodeHeaders, NodeResponse, nodeResponses, Response } from '../node-web';

describe('NodeHeaders', () => {
  it('reads names in any case and joins repeated values', () => {
    const headers = new NodeHeaders({ 'Content-Type': 'text/plain', Accept: ['a', 'b'], Skipped: undefined });
    headers.append('x-two', '1');
    headers.append('X-Two', '2');

    expect(headers.get('content-type')).toBe('text/plain');
    expect(headers.get('ACCEPT')).toBe('a, b');
    expect(headers.get('x-two')).toBe('1, 2');
    expect(headers.has('skipped')).toBe(false);
    expect(headers.get('missing')).toBeNull();
  });

  it('takes entries or another headers object, and lists what it holds', () => {
    const fromEntries = new NodeHeaders([['A', '1']]);
    const copy = new NodeHeaders(fromEntries);
    copy.set('b', '2');
    copy.delete('a');
    copy.set('c', '3');

    expect([...copy]).toEqual([
      ['b', '2'],
      ['c', '3'],
    ]);
    expect([...copy.keys()]).toEqual(['b', 'c']);
    expect([...copy.values()]).toEqual(['2', '3']);
    expect([...copy.entries()]).toEqual([...copy]);
    const seen: string[] = [];
    copy.forEach((value, key) => seen.push(`${key}=${value}`));
    expect(seen).toEqual(['b=2', 'c=3']);
    expect(new NodeHeaders(null).has('a')).toBe(false);
  });
});

describe('NodeResponse', () => {
  it('defaults to 200 with no body', () => {
    const response = new NodeResponse();

    expect(response).toMatchObject({ status: 200, statusText: '', body: null, ok: true });
  });

  it('writes JSON with its content type unless one is given', () => {
    const json = NodeResponse.json({ a: 1 }, { status: 404, headers: { 'x-a': 'b' } });
    const typed = NodeResponse.json([], { headers: { 'Content-Type': 'application/problem+json' } });

    expect(json).toMatchObject({ status: 404, body: '{"a":1}', ok: false });
    expect(json.headers.get('content-type')).toBe('application/json');
    expect(json.headers.get('x-a')).toBe('b');
    expect(typed.headers.get('content-type')).toBe('application/problem+json');
  });
});

describe("the SDK's Response and Headers", () => {
  it('are plain objects inside a request the Node transport handles', () => {
    nodeResponses.run(true, () => {
      expect(new Response('x', { status: 201 })).toBeInstanceOf(NodeResponse);
      expect(Response.json({ ok: true })).toBeInstanceOf(NodeResponse);
      expect(new Headers({ a: '1' })).toBeInstanceOf(NodeHeaders);
    });
  });

  it('are the global ones anywhere else', async () => {
    const response = new Response('x', { status: 201 }) as unknown as globalThis.Response;
    const json = Response.json({ ok: true }) as unknown as globalThis.Response;
    const headers = new Headers({ a: '1' });

    expect(response).toBeInstanceOf(globalThis.Response);
    await expect(response.text()).resolves.toBe('x');
    await expect(json.json()).resolves.toEqual({ ok: true });
    expect(headers).toBeInstanceOf(globalThis.Headers);
  });

  it('count both kinds of headers as Headers, and nothing else', () => {
    expect(new NodeHeaders() instanceof Headers).toBe(true);
    expect(new globalThis.Headers() instanceof Headers).toBe(true);
    expect({ get: () => null, forEach: () => undefined } instanceof Headers).toBe(false);
    expect((null as unknown as object) instanceof Headers).toBe(false);
  });
});
