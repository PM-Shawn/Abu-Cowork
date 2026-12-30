import { describe, expect, it } from 'vitest';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { runtimeHostContext } from '../runtimeHostContext';
import { requestUserQuestion } from './permissionBridgeRun';

const payload = { questions: [{ header: 'Scope', question: 'Which folder?', options: [{ label: 'reports' }, { label: 'drafts' }], multiSelect: false }] };

describe('permissionBridgeRun', () => {
  describe('requestUserQuestion', () => {
    it('asks the runtime host and returns its answer', async () => {
      const sent: Array<{ method: string; params: unknown }> = [];
      const host = {
        runId: 'run-1',
        transport: {
          request: async (method: string, params: unknown) => {
            sent.push({ method, params });
            return { answers: [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }] };
          },
          notify: () => {},
          drain: async () => {},
        },
      } as unknown as RuntimeHost;

      const answer = await runtimeHostContext.run(host, () => requestUserQuestion('tool-1', 'conv-1', payload as never));

      expect(sent).toEqual([{ method: 'question.ask', params: { runId: 'run-1', toolCallId: 'tool-1', conversationId: 'conv-1', payload } }]);
      expect(answer).toEqual({ answers: [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }] });
    });

    it('throws outside a runtime host', async () => {
      await expect(requestUserQuestion('tool-1', 'conv-1', payload as never)).rejects.toThrow('requires a runtime host');
    });
  });
});
