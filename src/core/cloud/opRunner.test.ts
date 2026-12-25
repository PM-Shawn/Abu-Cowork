import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearInputQueue, getQueuedInputs, type QueuedInput } from '@/core/agent/userInputQueue';
import { LINE } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { decideQueuedInput, queuedInputActions, restorePendingInputs, savePausedInputs } from './opRunner';

const LOCAL = 'notes';
const origin = { ...LINE, conversationId: 'cloud-1' };
const words = () => getQueuedInputs(LOCAL).map(({ text }) => text);

describe('messages from the cloud that wait on this computer', () => {
  let desk: ReturnType<typeof operationDesk>;
  const save = (inputs: QueuedInput[]) => savePausedInputs(LOCAL, origin, inputs, 'move');

  /** The application closed and was opened again. */
  async function restart() {
    clearInputQueue(LOCAL);
    await desk.restart();
    await restorePendingInputs();
  }

  beforeEach(() => { desk = operationDesk(LINE); });
  afterEach(() => { clearInputQueue(LOCAL); });

  it('come back in order after a restart, with their origin and what is known of them', async () => {
    await save([{ id: 'A', text: 'Sort them', timestamp: 1 }, { id: 'B', text: 'Then this', timestamp: 2, mayHaveRun: true }]);
    await restart();
    expect(getQueuedInputs(LOCAL)).toMatchObject([
      { id: 'A', text: 'Sort them', timestamp: 1, cloudOrigin: origin }, { id: 'B', text: 'Then this', timestamp: 2, cloudOrigin: origin, mayHaveRun: true },
    ]);
    expect(getQueuedInputs(LOCAL)[0].mayHaveRun).toBeUndefined();
  });

  it('stay away once they were dropped', async () => {
    await save([{ id: 'A', text: 'Sort them', timestamp: 1 }, { id: 'B', text: 'Then this', timestamp: 2 }]);
    await decideQueuedInput(LOCAL, getQueuedInputs(LOCAL)[0], 'drop');
    expect(words()).toEqual(['Then this']);
    await restart();
    expect(words()).toEqual(['Then this']);
  });

  it.each([undefined, true])('can be put back or dropped (may have run: %s)', mayHaveRun => {
    expect(queuedInputActions({ id: 'A', text: 'Sort them', timestamp: 1, ...(mayHaveRun && { mayHaveRun }) })).toEqual(['return', 'drop']);
  });
});
