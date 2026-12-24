import { describe, expect, it } from 'vitest';
import { isTemporary, markServiceError, markSpawnError, markTemporary } from './temporaryErrors';

const coded = (code: string) => Object.assign(new Error(code), { code });

describe('errors that pass by themselves', () => {
  it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'])('takes %s of a service of this machine', (code) => {
    const error = coded(code);
    expect(isTemporary(error)).toBe(false);
    markServiceError(error);
    expect(isTemporary(error)).toBe(true);
  });

  it.each(['EAGAIN', 'EMFILE', 'ENFILE'])('takes %s of a process that did not start', (code) => {
    const error = coded(code);
    markSpawnError(error);
    expect(isTemporary(error)).toBe(true);
  });

  it('takes no other code, and no code from the wrong place', () => {
    const missing = coded('ENOENT');
    const refused = coded('ECONNREFUSED');
    markServiceError(missing);
    markSpawnError(missing);
    markSpawnError(refused);
    expect([missing, refused, 'ECONNREFUSED', undefined].map(isTemporary)).toEqual([false, false, false, false]);
  });

  it('takes several failures only when each of them passes', () => {
    const passes = new Error('Busy');
    markTemporary(passes);
    expect(isTemporary(new AggregateError([passes, passes]))).toBe(true);
    expect(isTemporary(new AggregateError([passes, new Error('Broken')]))).toBe(false);
    expect(isTemporary(new AggregateError([]))).toBe(false);
  });
});
