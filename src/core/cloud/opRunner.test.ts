import { createHash } from 'node:crypto';
import { inputDigestSource } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearInputQueue, getQueuedInputs, type QueuedInput } from '@/core/agent/userInputQueue';
import { LINE } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { invokeCloud } from './bridge';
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

  describe('and came with their files', () => {
    const attachments = ['a.pdf', 'photo.png'].map(name => ({ name, size: 1, sha256: 'a'.repeat(64) }));
    const content = 'Compare them\n\n[Attachment: `/workspace/.abu-attachments/M/a.pdf`]\n[Attachment: `/workspace/.abu-attachments/M/photo.png`]';
    const target = { ...origin, localConversationId: LOCAL };
    const keep = (files: Record<string, string>) => invokeCloud('inputs.keepFiles', { ...target, messageId: 'M', files });

    beforeEach(async () => {
      const digest = createHash('sha256').update(inputDigestSource(content, attachments)).digest('hex');
      await invokeCloud('inputs.receive', { ...target, handoffId: 'move', saved: [], inputs: {
        hold: 'none', positions: [{ messageId: 'M', state: 'queued', position: 0 }],
        records: [{ conversationId: 'cloud-1', messageId: 'M', origin: [], source: 'user', hidden: false, digest,
          body: { content, timestamp: 1 }, attachments, fact: 'never' }],
      } });
    });

    it('wait for the files that are not here yet', async () => {
      await restart();
      expect(getQueuedInputs(LOCAL)).toEqual([
        { id: 'M', text: 'Compare them', timestamp: 1, cloudOrigin: origin, missingFiles: true, unconfirmed: true },
      ]);
      await keep({ 'a.pdf': '/copies/a.pdf' });
      await restart();
      expect(getQueuedInputs(LOCAL)).toMatchObject([{ missingFiles: true }]);
    });

    it('read as a message with files of this computer once all are here', async () => {
      await keep({ 'a.pdf': '/copies/a.pdf', 'photo.png': '/copies/photo.png' });
      await invokeCloud('inputs.confirm', { ...target, handoffId: 'move' });
      await restart();
      expect(getQueuedInputs(LOCAL)).toEqual([{
        id: 'M', text: '[Attachment: `/copies/a.pdf`]\n\nCompare them', timestamp: 1, cloudOrigin: origin,
        images: [{ id: 'M-0', data: '', mediaType: 'image/png', filePath: '/copies/photo.png' }],
      }]);
    });
  });

  it('take no decision until the server knows that they arrived', () => {
    expect(queuedInputActions({ id: 'A', text: 'Sort them', timestamp: 1, unconfirmed: true })).toEqual([]);
  });

  it.each([undefined, true])('can be put back or dropped (may have run: %s)', mayHaveRun => {
    expect(queuedInputActions({ id: 'A', text: 'Sort them', timestamp: 1, ...(mayHaveRun && { mayHaveRun }) })).toEqual(['return', 'drop']);
  });
});
