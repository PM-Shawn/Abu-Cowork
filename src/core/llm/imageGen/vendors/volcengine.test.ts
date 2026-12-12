import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyVolcengineError } from './volcengine';

describe('classifyVolcengineError', () => {
  afterEach(() => vi.restoreAllMocks());

  it('scans the text of a body that is not JSON', () => {
    expect(classifyVolcengineError('SetLimitExceeded: usage limit reached')).toBe('limit');
    expect(classifyVolcengineError('<html><body>Bad Gateway</body></html>')).toBeUndefined();
  });

  it('lets an error other than "not JSON" from the parse surface instead of scanning the text', () => {
    vi.spyOn(JSON, 'parse').mockImplementation(() => { throw new RangeError('parser defect'); });
    expect(() => classifyVolcengineError('{"error":{"code":"SetLimitExceeded"}}')).toThrow(new RangeError('parser defect'));
  });
});
