import { subjectOfValue } from '../sign-in-subject';

describe('subjectOfValue', () => {
  it('makes one subject, in the form of a UUID, from one value', () => {
    expect(subjectOfValue('dana@example.com')).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(subjectOfValue('dana@example.com')).toBe(subjectOfValue('dana@example.com'));
  });

  it('makes a subject of its own from a value in other letter case', () => {
    expect(subjectOfValue('Dana')).not.toBe(subjectOfValue('dana'));
  });

  it('makes the subject of the lower-case form with ignoreCase', () => {
    expect(subjectOfValue('Dana', { ignoreCase: true })).toBe(subjectOfValue('dana'));
  });
});
