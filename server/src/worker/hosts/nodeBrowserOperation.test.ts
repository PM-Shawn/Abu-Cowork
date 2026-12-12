import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { BrowserOperationMetadata as ToolExecutionMetadata } from './nodeBrowserOperation';
import { batchHandoffResult, createNodeBrowserOperation } from './nodeBrowserOperation';
import { runBatch } from '../../../../abu-browser-bridge/src/batch';
import { BrowserHandoffRequired } from './browserTakeover';

const identity = { actionId: 'original-action', environmentId: 'environment-one' };
const target = { tabId: 1, frameId: 'f0', nativeFrameId: 'native-frame', loaderId: 'original-loader' };
const receipt = { ...identity, dialogId: 'original-dialog', target, sourceOrigin: 'https://approved.test' };
const dialog = { type: 'confirm', message: 'Page-authored question', defaultPrompt: '', openedAt: 100 };

it.each(['completed', 'declined'])('keeps the completed batch steps when the person %s the handoff', async outcome => {
  const message = `The person ${outcome} the browser step.`;
  const handoff = new BrowserHandoffRequired(async () => ({ success: outcome === 'completed', message }));
  const batch = await runBatch({
    now: () => 0,
    async send(action) {
      if (action === 'get_tabs') return { success: true, data: { windows: [{ tabs: [{ tabId: 1, url: 'https://shop.test' }] }] } };
      if (action === 'fill') return { success: true, data: { success: true } };
      throw handoff;
    },
  }, 1, [
    { action: 'fill', locator: { css: '#name' }, value: 'alice' },
    { action: 'click', locator: { css: '#next' } },
    { action: 'click', locator: { css: '#submit' } },
  ]);
  const result = await handoff.complete();
  const before = batchHandoffResult(batch, result.message, false);
  expect(before).toMatchObject({ message, remainingSteps: 2,
    completedSteps: [{ index: 0, action: 'fill', ok: true, result: { success: true } }] });
  expect(before).not.toHaveProperty('failedStep');
  const after = batchHandoffResult(batch, result.message, true);
  expect(after).toMatchObject({ message, remainingSteps: 1,
    completedSteps: [{ index: 0, action: 'fill', ok: true }, { index: 1, action: 'click', ok: true }] });
  expect(after.completedSteps[1]).not.toHaveProperty('error');
});

describe('ordered original browser operation states', () => {
  it('preserves both observer failures while attempting the original unknown terminal', async () => {
    const first = new Error('Original waiting delivery failed');
    const second = new Error('Original terminal delivery failed');
    const attempts: ToolExecutionMetadata[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', async reportMetadata(value) {
      attempts.push(value);
      throw value.browserOperation?.state === 'waiting' ? first : second;
    } });
    await expect(operation.waitForDialog(receipt, dialog)).rejects.toBe(first);
    const observed = await operation.finish('actual native result', true).then(() => ({ success: true }), error => ({ error }));
    expect(observed).toHaveProperty('error');
    if (!('error' in observed)) throw new Error('Expected original observer failures');
    expect(observed.error).toBeInstanceOf(AggregateError);
    expect((observed.error as AggregateError).errors).toEqual([first, second]);
    expect(attempts.map(value => value.browserOperation?.state)).toEqual(['waiting', 'terminal']);
    expect(attempts[1].browserOperation).toEqual(expect.objectContaining({ success: false, execution: 'unknown' }));
  });
  it('waits for the actual asynchronous observer and preserves event order', async () => {
    let release!: () => void;
    let arrive!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    const states: string[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', async reportMetadata(value) {
      z.json().parse(value);
      if (value.browserOperation?.state === 'waiting') { arrive(); await gate; }
      states.push(value.browserOperation?.state ?? 'observed');
    } });
    const waiting = operation.waitForDialog(receipt, dialog);
    const waitingObserved = waiting.then(() => ({ success: true }), error => ({ error }));
    await Promise.race([arrived, waitingObserved.then(result => {
      if ('error' in result) throw result.error;
      throw new Error('Original observer completed before its arrival barrier');
    })]);
    const terminal = operation.finish('original result', true);
    const terminalObserved = terminal.then(value => ({ value }), error => ({ error }));
    try {
      expect(states).toEqual([]);
      release();
      expect(await waitingObserved).toEqual({ success: true });
      expect(await terminalObserved).toEqual(expect.objectContaining({ value: expect.objectContaining({ state: 'terminal' }) }));
      expect(states).toEqual(['waiting', 'terminal']);
    } finally { release(); await waitingObserved; await terminalObserved; }
  });
  it('omits unavailable terminal values at the strict JSON callback boundary', async () => {
    const metadata: ToolExecutionMetadata[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', reportMetadata(value) {
      z.json().parse(value); metadata.push(value);
    } });
    await operation.finish(undefined, false);
    expect(Object.hasOwn(metadata[0].browserOperation!, 'result')).toBe(false);
  });
  it('publishes waiting without success and one terminal for the same action', async () => {
    const metadata: ToolExecutionMetadata[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', reportMetadata: value => { metadata.push(value); } });
    operation.setTarget(target);
    await operation.waitForDialog(receipt, dialog);
    const waiting = await operation.waiting;
    expect(Object.hasOwn(waiting, 'success')).toBe(false);
    expect(Object.hasOwn(metadata[0], 'browserOutcome')).toBe(false);
    operation.recordAction('click', true);
    await operation.finish('original native result', true);
    expect(metadata.map(value => value.browserOperation?.state)).toEqual(['waiting', 'terminal']);
    expect(metadata.map(value => value.browserOperation?.sequence)).toEqual([1, 2]);
    expect(metadata[1].browserOperation).toEqual(expect.objectContaining({ ...identity,
      state: 'terminal', success: true, execution: 'completed', result: 'original native result' }));
    await expect(operation.finish('duplicate', true)).rejects.toThrow('already ended');
    expect(metadata).toHaveLength(2);
  });
  it('preserves separate dialog sequences before the original terminal', async () => {
    const metadata: ToolExecutionMetadata[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', reportMetadata: value => { metadata.push(value); } });
    await operation.waitForDialog(receipt, dialog);
    await operation.waitForDialog({ ...receipt, dialogId: 'second-dialog' }, dialog);
    await operation.finish('original finished', true);
    expect(metadata.map(value => value.browserOperation?.sequence)).toEqual([1, 2, 3]);
    expect((await operation.waiting).receipt.dialogId).toBe('original-dialog');
  });
  it('rejects duplicate, other-action and other-environment events', async () => {
    const metadata: ToolExecutionMetadata[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', reportMetadata: value => { metadata.push(value); } });
    await expect(operation.waitForDialog({ ...receipt, actionId: 'another-action' }, dialog)).rejects.toThrow();
    await expect(operation.waitForDialog({ ...receipt, environmentId: 'another-environment' }, dialog)).rejects.toThrow();
    await operation.waitForDialog(receipt, dialog);
    await expect(operation.waitForDialog(receipt, dialog)).rejects.toThrow();
    expect(metadata).toHaveLength(1);
  });
  it('retains unknown execution after the dialog expires', async () => {
    const metadata: ToolExecutionMetadata[] = [];
    const operation = createNodeBrowserOperation({ identity, toolName: 'abu-browser__click', reportMetadata: value => { metadata.push(value); } });
    await operation.waitForDialog(receipt, dialog);
    operation.markUnknown('dialog_expired');
    operation.recordAction('click', true);
    await operation.finish('native code resumed', true);
    expect(metadata[1].browserOperation).toEqual(expect.objectContaining({ state: 'terminal', success: false,
      execution: 'unknown', reason: 'dialog_expired' }));
    expect(metadata[1].browserOutcome?.success).toBe(false);
  });
});
