import { describe, expect, it } from 'vitest';
import { captureRuntimeBrowserAuthorization } from './runtimeBrowserAuthorization';

describe('trusted runtime browser authorization', () => {
  it('captures immutable independent origin, frame, mode and file facts', () => {
    const source = { unattended: true, expectedOrigin: 'https://example.test',
      popupOrigin: 'https://example.test', expectedFrameOrigins: { f2: 'https://frame.test' },
      approvedUploadFiles: [{ path: '/work/report.txt', name: 'report.txt', size: 4, mtimeMs: 100, ino: '9007199254740993' }],
      createIfEmpty: false, framesForTab: 1 };
    const grant = captureRuntimeBrowserAuthorization(source);
    source.expectedFrameOrigins.f2 = 'https://changed.test';
    source.approvedUploadFiles[0].path = '/work/changed.txt';
    expect(grant.expectedFrameOrigins?.f2).toBe('https://frame.test');
    expect(grant.approvedUploadFiles?.[0].path).toBe('/work/report.txt');
    expect(Object.isFrozen(grant)).toBe(true);
    expect(Object.isFrozen(grant.expectedFrameOrigins)).toBe(true);
    expect(Object.isFrozen(grant.approvedUploadFiles?.[0])).toBe(true);
  });
  it.each([undefined, null, {}, { unattended: 'true' }, { unattended: false, createIfEmpty: true },
    { unattended: false, ownerId: 'another-owner' }, { unattended: false, runId: 'another-run' },
    { unattended: false, _meta: {} }, { unattended: false, expectedFrameOrigins: { arbitrary: 'https://frame.test' } },
  ])('refuses incomplete or unexpected grant fields: %j', input => {
    expect(() => captureRuntimeBrowserAuthorization(input)).toThrow();
  });
  it.each(['https://example.test/path', 'https://example.test/', 'https://example.test?api_key=value',
    'https://example.test#value', 'https://name:secret@example.test', 'https://example.test.', 'file:///work/report.txt', 'invalid',
  ])('requires a normalized HTTP(S) origin: %s', expectedOrigin => {
    expect(() => captureRuntimeBrowserAuthorization({ unattended: false, expectedOrigin })).toThrow();
  });
  it.each([
    { path: '/work/a', name: 'a', size: 1, mtimeMs: 0 },
    { path: '/work/a', name: 'a', size: 21 * 1024 * 1024, mtimeMs: 1 },
    { path: '/work/a', name: 'a', size: 1, mtimeMs: 1, base64: 'YQ==' },
    { path: '/work/a', name: 'a', size: 1, mtimeMs: 1, ino: '01' },
  ])('refuses bytes, missing identity and unbounded upload grants: %j', approved => {
    expect(() => captureRuntimeBrowserAuthorization({ unattended: false, approvedUploadFiles: [approved] })).toThrow();
  });
});
