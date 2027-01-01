import { describe, expect, it } from 'vitest';
import { answerCloseRequest, hasRunningLocalConversation } from './closeRequest';

describe('closeRequest', () => {
  it('warns on window close only for running writable conversations', () => {
    const cloud = { id: 'cloud', status: 'running' as const, readOnly: true };
    expect(hasRunningLocalConversation({ cloud, local: { id: 'local', status: 'idle' } })).toBe(false);
    expect(hasRunningLocalConversation({ cloud, local: { id: 'local', status: 'running' } })).toBe(true);
  });

  describe('answerCloseRequest', () => {
    it('asks with the background command count the main process sent', () => {
      expect(answerCloseRequest({ backgroundCommandCount: 3 }, 'ask')).toEqual({ kind: 'ask', backgroundCommandCount: 3 });
      expect(answerCloseRequest({ backgroundCommandCount: 0 }, 'ask')).toEqual({ kind: 'ask', backgroundCommandCount: 0 });
    });

    it('quits or minimizes without asking under those settings', () => {
      expect(answerCloseRequest({ backgroundCommandCount: 2 }, 'quit')).toEqual({ kind: 'quit' });
      expect(answerCloseRequest({ backgroundCommandCount: 2 }, 'minimize')).toEqual({ kind: 'minimize' });
    });
  });
});
