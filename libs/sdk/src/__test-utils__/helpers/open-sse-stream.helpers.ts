/// <reference types="jest" />
/** An SSE response that a spec reads while the server keeps it open. */
export class OpenSseStream<T> {
  /** The `data:` events so far, parsed as JSON. */
  readonly events: T[] = [];
  private readonly body: ReadableStreamDefaultReader<Uint8Array>;
  private wake: () => void = () => undefined;

  constructor(response: Response) {
    if (response.status !== 200 || !response.body) throw new Error(`no stream was opened: HTTP ${response.status}`);
    this.body = response.body.getReader();
    void this.read();
  }

  /** The events once `isComplete`; throws, with what arrived, when they are not within `timeoutMs`. */
  async until(isComplete: (events: T[]) => boolean, timeoutMs = 5_000): Promise<T[]> {
    const deadline = Date.now() + timeoutMs;
    while (!isComplete(this.events)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`not received within ${timeoutMs} ms, only: ${JSON.stringify(this.events)}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        timer = setTimeout(resolve, left);
      });
      clearTimeout(timer);
    }
    return this.events;
  }

  async close(): Promise<void> {
    await this.body.cancel().catch(() => undefined);
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await this.body.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      text += decoder.decode(value, { stream: true });
      const blocks = text.split('\n\n');
      text = blocks.pop() ?? '';
      for (const block of blocks) {
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice('data:'.length).trim())
          .join('\n');
        if (data) this.events.push(JSON.parse(data) as T);
      }
      this.wake();
    }
  }
}
