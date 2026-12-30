import { describe, expect, it } from 'vitest';
import { captureRuntimeBrowserOperation } from './runtimeBrowserOperation';

describe('trusted browser operation identity', () => {
  it('captures one environment and an immutable reply to the original action', () => {
    const source = { actionId: 'reply-action', environmentId: 'environment-one',
      replyTo: { actionId: 'original-action', dialogId: 'original-dialog' } };
    const context = captureRuntimeBrowserOperation(source, 'environment-one');
    source.replyTo.dialogId = 'another-dialog';
    expect(context.replyTo?.dialogId).toBe('original-dialog');
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.replyTo)).toBe(true);
  });
  it('rejects another environment before admission', () => {
    expect(() => captureRuntimeBrowserOperation({ actionId: 'action-one', environmentId: 'another-environment' },
      'environment-one')).toThrow('another environment');
  });
  it.each([undefined, null, {}, { actionId: 'action-one' }, { actionId: '', environmentId: 'environment-one' },
    { actionId: 'action-one', environmentId: 'environment-one', success: true },
    { actionId: 'action-one', environmentId: 'environment-one', replyTo: { actionId: 'original-action' } },
    { actionId: 'action-one', environmentId: 'environment-one', replyTo: { actionId: 'original-action',
      dialogId: 'original-dialog', accepted: true } },
  ])('rejects incomplete or unexpected dispatch fields: %j', value => {
    expect(() => captureRuntimeBrowserOperation(value, 'environment-one')).toThrow();
  });
});
