describe('lazy-js-yaml', () => {
  afterEach(() => {
    jest.dontMock('js-yaml');
    jest.resetModules();
  });

  it('loads js-yaml the first time one of its exports is read', () => {
    const loadAll = jest.fn();
    const loadJsYaml = jest.fn(() => ({ loadAll, dump: jest.fn() }));
    jest.doMock('js-yaml', loadJsYaml);

    jest.isolateModules(() => {
      const lazyYaml = require('../lazy-js-yaml');
      expect(loadJsYaml).not.toHaveBeenCalled();

      expect(lazyYaml.loadAll).toBe(loadAll);
      expect(loadJsYaml).toHaveBeenCalledTimes(1);
    });
  });

  it('exports what the eager module exports', () => {
    const lazyYaml = require('../lazy-js-yaml');
    const eagerYaml = require('../js-yaml');

    expect(Object.keys(lazyYaml).sort()).toEqual(Object.keys(eagerYaml).sort());
    for (const name of Object.keys(eagerYaml)) expect(lazyYaml[name]).toBe(eagerYaml[name]);
    expect(lazyYaml.loadAll('a: 1')).toEqual([{ a: 1 }]);
  });
});
