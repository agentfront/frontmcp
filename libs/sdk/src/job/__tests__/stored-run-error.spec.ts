import { JobTimeoutError } from '../../errors';
import { storedRunError } from '../job-attempt';

describe('the error a run record keeps', () => {
  const nodeEnv = process.env['NODE_ENV'];
  const logger = { error: jest.fn() };

  beforeEach(() => logger.error.mockClear());

  afterEach(() => {
    process.env['NODE_ENV'] = nodeEnv;
  });

  it('has the name and message of what a job threw, in development', () => {
    process.env['NODE_ENV'] = 'development';

    expect(storedRunError(new TypeError('no ledger'), 'Run r-1', logger)).toEqual({
      name: 'TypeError',
      message: 'no ledger',
    });
    expect(storedRunError('plain text', 'Run r-1', logger)).toEqual({ name: 'Error', message: 'plain text' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('has an error id in production, under which the log has the message', () => {
    process.env['NODE_ENV'] = 'production';

    const { name, message } = storedRunError(new TypeError('no ledger'), 'Run r-1', logger);

    const errorId = /err_\w+/.exec(message)?.[0];
    expect({ name, message }).toEqual({ name: 'TypeError', message: expect.stringContaining('error ID') });
    expect(logger.error).toHaveBeenCalledWith(`Run r-1 failed (error ID: ${errorId}): no ledger`);
  });

  it('has the message of a public error in production', () => {
    process.env['NODE_ENV'] = 'production';
    const error = new JobTimeoutError('report', 5_000);

    expect(storedRunError(error, 'Run r-1', logger)).toEqual({ name: error.name, message: error.message });
    expect(logger.error).not.toHaveBeenCalled();
  });
});
