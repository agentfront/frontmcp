const AJV_MODULE = '@modelcontextprotocol/server/validators/ajv';

describe('lazy-mcp-server', () => {
  afterEach(() => {
    jest.dontMock(AJV_MODULE);
    jest.resetModules();
  });

  it('loads the Ajv validator the first time one is built', () => {
    const { AjvJsonSchemaValidator: SdkValidator } = jest.requireActual(AJV_MODULE);
    const loadAjvModule = jest.fn(() => ({ AjvJsonSchemaValidator: SdkValidator }));
    jest.doMock(AJV_MODULE, loadAjvModule);

    jest.isolateModules(() => {
      const { AjvJsonSchemaValidator } = require('../lazy-mcp-server');
      expect(loadAjvModule).not.toHaveBeenCalled();

      const validator = new AjvJsonSchemaValidator();
      expect(loadAjvModule).toHaveBeenCalledTimes(1);
      expect(validator).toBeInstanceOf(SdkValidator);
    });
  });

  it('builds a validator that checks values as the eager one does', () => {
    const lazy = require('../lazy-mcp-server');
    const eager = require('../node-mcp-server');
    const schema = { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } as const;

    for (const { AjvJsonSchemaValidator } of [lazy, eager]) {
      const validate = new AjvJsonSchemaValidator().getValidator(schema);
      expect(validate({ a: 1 })).toMatchObject({ valid: true, data: { a: 1 } });
      expect(validate({ a: 'one' })).toMatchObject({ valid: false });
    }
    expect(lazy.Server).toBe(eager.Server);
  });

  it('builds an instance of its own class, and of a subclass with its overrides', () => {
    const { AjvJsonSchemaValidator } = require('../lazy-mcp-server');
    const { AjvJsonSchemaValidator: SdkValidator } = jest.requireActual(AJV_MODULE);
    class CountingValidator extends AjvJsonSchemaValidator {
      calls = 0;
      getValidator(schema: object) {
        this.calls++;
        return super.getValidator(schema);
      }
    }

    const plain = new AjvJsonSchemaValidator();
    expect(plain).toBeInstanceOf(AjvJsonSchemaValidator);
    expect(plain).toBeInstanceOf(SdkValidator);

    const counting = new CountingValidator();
    expect(counting).toBeInstanceOf(CountingValidator);
    expect(counting).toBeInstanceOf(AjvJsonSchemaValidator);
    expect(counting.getValidator({ type: 'string' })('ok')).toMatchObject({ valid: true });
    expect(counting.calls).toBe(1);
  });
});
