import { ResourceEmitter, type ResourceChangeEvent } from '../resource.events';

const change: ResourceChangeEvent = { kind: 'updated', changeScope: 'global', version: 1, snapshot: [] };

describe('ResourceEmitter', () => {
  it('calls every listener of a change, and tells of one that threw', () => {
    const failures: unknown[] = [];
    const emitter = new ResourceEmitter((error) => failures.push(error));
    const heard: string[] = [];
    emitter.on(() => {
      throw new Error('listener failed');
    });
    emitter.on((event) => heard.push(event.kind));

    emitter.emit(change);

    expect(heard).toEqual(['updated']);
    expect(failures).toEqual([new Error('listener failed')]);
  });
});
