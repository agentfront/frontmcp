import { errorTextForLog, idForLog, stackForLog, textForLog } from '../log-text';

describe('a text of a caller in a log line', () => {
  it('is shown up to 200 characters, with its length where it is longer', () => {
    expect(textForLog('tools/list')).toBe('tools/list');
    expect(textForLog('m'.repeat(201))).toBe(`${'m'.repeat(200)}... (201 characters)`);
    expect(textForLog(undefined)).toBeUndefined();
  });

  it('is shown up to 1,000 characters in the message of an error', () => {
    expect(errorTextForLog('Tool not found')).toBe('Tool not found');
    expect(errorTextForLog('m'.repeat(1_001))).toBe(`${'m'.repeat(1_000)}... (1001 characters)`);
  });

  it('leaves room for the frames in the stack of an error', () => {
    const frames = '\n    at run (/srv/app/main.js:1:1)'.repeat(10);
    expect(stackForLog(`Error: no${frames}`)).toBe(`Error: no${frames}`);
    expect(stackForLog(`${'m'.repeat(5_000)}${frames}`)).toBe(`${'m'.repeat(200)}... (5000 characters)${frames}`);
    expect(stackForLog('m'.repeat(2_001))).toBe(`${'m'.repeat(2_000)}... (2001 characters)`);
    expect(stackForLog(undefined)).toBeUndefined();
  });

  it('is the id of a message, which can be a number too', () => {
    expect(idForLog(7)).toBe(7);
    expect(idForLog('call-7')).toBe('call-7');
    expect(idForLog(null)).toBeUndefined();
  });
});
