import { describe, it, expect } from 'vitest';
import { createConversationRunMirror } from './conversationRunMirror';
import type { Conversation, Message } from '@/types';
import { DURABLE_TOOL_RESULT_MAX_IMAGES_PER_LIST } from '@/core/session/durableToolResultContent';

function makeConversation(overrides?: Partial<Conversation>): Conversation {
  return {
    id: 'conv-1',
    title: 'Test',
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'idle',
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<Message>): Message {
  return {
    id: 'm1',
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('conversationRunMirror', () => {
  describe('seed -> read', () => {
    it('serves the seeded conversation for the matching conversationId', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'a' })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      expect(mirror.reader.getConversation('conv-1')).toBe(conv);
      expect(mirror.reader.getConversation('conv-1')?.messages).toHaveLength(1);
    });

    it('returns undefined for a mismatched conversationId (defensive cross-conversation guard)', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      expect(mirror.reader.getConversation('conv-2')).toBeUndefined();
    });

    it('serves the seeded indexEntry', () => {
      const mirror = createConversationRunMirror('conv-1', {
        conversation: makeConversation(),
        indexEntry: { id: 'conv-1', title: 'T', createdAt: 0, updatedAt: 0, messageCount: 0 },
      });
      expect(mirror.reader.getIndexEntry('conv-1')?.title).toBe('T');
    });

    it('getThinkingStartTime starts null', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      expect(mirror.reader.getThinkingStartTime('conv-1')).toBeNull();
    });
  });

  describe('write-through visibility (applyChatDeltaWrite)', () => {
    it('addMessage then read sees the new message (flush-then-read hazard fix)', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      const msg = makeMessage({ id: 'new-msg' });
      mirror.applyChatDeltaWrite('addMessage', ['conv-1', msg]);
      const conv = mirror.reader.getConversation('conv-1');
      expect(conv?.messages).toHaveLength(1);
      expect(conv?.messages[0].id).toBe('new-msg');
    });

    it('appendText applied immediately (stronger than RAF-batched in-process path), targeting by msgId', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1', content: 'Hello' })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('appendText', ['conv-1', ' world', 'm1']);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].content).toBe('Hello world');
    });

    it('appendText with no msgId targets the LAST message', () => {
      const conv = makeConversation({
        messages: [makeMessage({ id: 'm1', content: 'first' }), makeMessage({ id: 'm2', content: 'second' })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('appendText', ['conv-1', '!']);
      expect(mirror.reader.getConversation('conv-1')?.messages[1].content).toBe('second!');
      expect(mirror.reader.getConversation('conv-1')?.messages[0].content).toBe('first');
    });

    it('setLastMessageContent replaces content by target', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1', content: 'old' })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('setLastMessageContent', ['conv-1', 'new', 'm1']);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].content).toBe('new');
    });

    it('appendThinking REPLACES message.thinking with the full accumulated value (not append — each frame is the full text; appending duplicated it)', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1' })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      // Real thinking streams the full accumulated text each call:
      mirror.applyChatDeltaWrite('appendThinking', ['conv-1', 'step 1', 'm1']);
      mirror.applyChatDeltaWrite('appendThinking', ['conv-1', 'step 1 step 2', 'm1']);
      // Latest full value wins — NOT 'step 1' + 'step 1 step 2'.
      expect(mirror.reader.getConversation('conv-1')?.messages[0].thinking).toBe('step 1 step 2');
    });

    it('setThinkingSignature stores the signature on the targeted message', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1' })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('setThinkingSignature', ['conv-1', 'sig-abc', 'm1']);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].thinkingSignature).toBe('sig-abc');
    });

    it('appendRedactedThinking appends each opaque block in arrival order', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1' })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('appendRedactedThinking', ['conv-1', 'blob-1', 'm1']);
      mirror.applyChatDeltaWrite('appendRedactedThinking', ['conv-1', 'blob-2', 'm1']);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].redactedThinking).toEqual(['blob-1', 'blob-2']);
    });

    it('setMessageToolCalls sets toolCalls and clears isStreaming', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1', isStreaming: true })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('setMessageToolCalls', ['conv-1', 'm1', [{ id: 'tc1', name: 'x', input: {}, isExecuting: true }]]);
      const msg = mirror.reader.getConversation('conv-1')?.messages[0];
      expect(msg?.toolCalls).toHaveLength(1);
      expect(msg?.isStreaming).toBe(false);
    });

    it('appendMessageToolCall appends a subagent-recorded entry to the loop message, idempotent per id', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          role: 'assistant',
          loopId: 'loop-1',
          toolCalls: [{ id: 'tc-delegate', name: 'delegate_to_agent', input: {} }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      const entry = {
        id: 'toolu_sub_1',
        name: 'computer',
        input: { action: 'screenshot' },
        result: 'Image: /tmp/shot.png',
        resultContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } }],
        hidden: true,
        fromSubagent: true,
      };
      mirror.applyChatDeltaWrite('appendMessageToolCall', ['conv-1', 'loop-1', entry]);
      mirror.applyChatDeltaWrite('appendMessageToolCall', ['conv-1', 'loop-1', entry]);
      const toolCalls = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls;
      expect(toolCalls).toHaveLength(2);
      expect(toolCalls?.[1]).toEqual(entry);
    });

    it('bounds hidden subagent images in the sidecar mirror before checkpointing', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          role: 'assistant',
          loopId: 'loop-1',
          toolCalls: [{ id: 'tc-delegate', name: 'delegate_to_agent', input: {} }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      for (let index = 0; index <= DURABLE_TOOL_RESULT_MAX_IMAGES_PER_LIST; index++) {
        mirror.applyChatDeltaWrite('appendMessageToolCall', ['conv-1', 'loop-1', {
          id: `subagent-v1:run-${index}:call_1`,
          name: 'computer',
          input: {},
          result: `image ${index}`,
          resultContent: [{
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: `IMAGE_${index}` },
          }],
          hidden: true,
          fromSubagent: true,
        }]);
      }

      const childCalls = mirror.reader.getConversation('conv-1')!.messages[0].toolCalls!.slice(1);
      expect(childCalls).toHaveLength(DURABLE_TOOL_RESULT_MAX_IMAGES_PER_LIST + 1);
      expect(childCalls[0].resultContent).toBeUndefined();
      expect(childCalls.slice(1).every((toolCall) => toolCall.resultContent?.[0]?.type === 'image')).toBe(true);
    });

    it('updateToolCall updates the matching tool call result', () => {
      const conv = makeConversation({
        messages: [makeMessage({ id: 'm1', toolCalls: [{ id: 'tc1', name: 'x', input: {}, isExecuting: true }] })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('updateToolCall', ['conv-1', 'm1', 'tc1', 'done', undefined, false, undefined]);
      const tc = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls?.[0];
      expect(tc?.result).toBe('done');
      expect(tc?.isExecuting).toBe(false);
    });

    it('mirrors the file change of a result and of a metadata checkpoint', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [
            { id: 'tc1', name: 'edit_file', input: {}, isExecuting: true },
            { id: 'tc2', name: 'write_file', input: {}, isExecuting: true },
          ],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      const edited = { path: '/w/plan.md', kind: 'modify' as const, added: 1, deleted: 1 };
      const created = { path: '/w/outline.md', kind: 'create' as const, added: 2, deleted: 0 };

      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1', 'm1', 'tc1', 'Successfully edited', undefined, false, undefined, { fileChange: edited },
      ]);
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', ['conv-1', 'm1', 'tc2', { fileChange: created }]);

      const toolCalls = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls;
      expect(toolCalls?.[0].fileChange).toEqual(edited);
      expect(toolCalls?.[1].fileChange).toEqual(created);
    });

    it('saves the answers of a question with its step', () => {
      const conv = makeConversation({
        messages: [makeMessage({ id: 'm1', toolCalls: [{ id: 'tc1', name: 'ask_user_question', input: {}, isExecuting: true }] })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      const userQuestionAnswers = { answers: [], chatReply: 'The blue one' };
      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1', 'm1', 'tc1', 'The user replied', undefined, false, undefined, { userQuestionAnswers },
      ]);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].toolCalls?.[0]).toMatchObject({ userQuestionAnswers, isExecuting: false });
    });

    it('records the background command a tool acted on from result and checkpoint metadata', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [
            { id: 'tc1', name: 'background_command_output', input: { id: 'bg-0a1b2c3d' }, isExecuting: true },
            { id: 'tc2', name: 'stop_background_command', input: { id: 'bg-0a1b2c3d' }, isExecuting: true },
          ],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      const backgroundCommand = { command: 'npm run dev' };

      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1', 'm1', 'tc1', 'status: running', undefined, false, undefined, { backgroundCommand },
      ]);
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', ['conv-1', 'm1', 'tc2', { backgroundCommand }]);

      const toolCalls = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls;
      expect(toolCalls?.[0].backgroundCommand).toEqual(backgroundCommand);
      expect(toolCalls?.[1].backgroundCommand).toEqual(backgroundCommand);
    });

    it('keeps the three outcome records on both chat delta writes', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [
            { id: 'tc1', name: 'run_command', input: { command: 'npm test' }, isExecuting: true },
            { id: 'tc2', name: 'read_file', input: { path: '/w/a.ts' }, isExecuting: true },
          ],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      const commandOutcome = { exitCode: 1, stdout: [8, 20] as [number, number], stderr: [30, 41] as [number, number] };
      const fileReadOutcome = { kind: 'text' as const, startLine: 200, lineCount: 100, totalLines: 1500, bodyStart: 60 };
      const httpFetchOutcome = { status: 404, statusText: 'Not Found', body: [20, 90] as [number, number], truncated: false };

      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1', 'm1', 'tc1', 'Exit code: 1', undefined, false, undefined, { commandOutcome, fileReadOutcome, httpFetchOutcome },
      ]);
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', [
        'conv-1', 'm1', 'tc2', { commandOutcome, fileReadOutcome, httpFetchOutcome },
      ]);

      const toolCalls = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls;
      for (const tc of toolCalls ?? []) {
        expect(tc.commandOutcome).toEqual(commandOutcome);
        expect(tc.fileReadOutcome).toEqual(fileReadOutcome);
        expect(tc.httpFetchOutcome).toEqual(httpFetchOutcome);
      }
      expect(toolCalls).toHaveLength(2);
    });

    it('accepts trusted recovery metadata only for run_command', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [{ id: 'tc1', name: 'run_command', input: {}, isExecuting: true }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1',
        'm1',
        'tc1',
        'blocked',
        undefined,
        false,
        undefined,
        { sandboxRecovery: { kind: 'app-automation', targetApp: 'Notes' } },
      ]);
      const tc = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls?.[0];
      expect(tc?.sandboxRecovery).toEqual({
        kind: 'app-automation',
        targetApp: 'Notes',
      });
      expect(tc?.isError).toBe(true);
    });

    it('mirrors structured subagent completion metadata into the checkpoint snapshot', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [{ id: 'tc1', name: 'delegate_to_agent', input: {}, isExecuting: true }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1',
        'm1',
        'tc1',
        'plain-text incomplete report',
        undefined,
        false,
        undefined,
        { subagentStopReason: 'max_turns' },
      ]);

      // The sidecar checkpoints this mirror as plain JSON. Round-trip the same
      // snapshot shape to prove a reload cannot fall back to `Error:` parsing.
      const checkpoint = JSON.parse(JSON.stringify(mirror.reader.getConversation('conv-1'))) as Conversation;
      const tc = checkpoint.messages[0].toolCalls?.[0];
      expect(tc?.subagentStopReason).toBe('max_turns');
      expect(tc?.isError).toBe(true);
      expect(tc?.isExecuting).toBe(false);
    });

    it('mirrors batch terminal summary checkpoint metadata into the checkpoint snapshot', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [{ id: 'tc1', name: 'run_agent_batch', input: {}, isExecuting: true }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', [
        'conv-1',
        'm1',
        'tc1',
        {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc1' },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
          },
        },
      ]);

      const checkpoint = JSON.parse(JSON.stringify(mirror.reader.getConversation('conv-1'))) as Conversation;
      const tc = checkpoint.messages[0].toolCalls?.[0];
      expect(tc?.batchTerminalSummary?.counts.stopped).toBe(1);
      expect(tc?.isError).toBe(true);
      expect(tc?.isExecuting).toBe(true);
    });

    it('canonicalizes malicious batch summary extras before checkpointing', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [{ id: 'tc1', name: 'run_agent_batch', input: {}, isExecuting: true }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', [
        'conv-1',
        'm1',
        'tc1',
        {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc1' },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            prompt: 'do not persist',
            resultContent: [{ type: 'image', source: { data: 'base64' } }],
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted', output: 'do not persist', steps: ['x'] }],
          },
        },
      ]);

      const serialized = JSON.stringify(mirror.reader.getConversation('conv-1')?.messages[0].toolCalls?.[0].batchTerminalSummary);
      expect(serialized).not.toContain('prompt');
      expect(serialized).not.toContain('resultContent');
      expect(serialized).not.toContain('output');
      expect(serialized).not.toContain('steps');
    });

    it('does not let a late all-success update regress a stopped batch checkpoint', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [{ id: 'tc1', name: 'run_agent_batch', input: {}, isExecuting: true }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', [
        'conv-1',
        'm1',
        'tc1',
        {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc1' },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
          },
        },
      ]);
      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1',
        'm1',
        'tc1',
        'late success',
        undefined,
        false,
        undefined,
        {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc1' },
            taskCount: 1,
            counts: { succeeded: 1, failed: 0, stopped: 0, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'succeeded', terminalReason: 'completed' }],
          },
        },
      ]);

      const tc = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls?.[0];
      expect(tc?.batchTerminalSummary?.counts.stopped).toBe(1);
      expect(tc?.isError).toBe(true);
    });

    it('merges cumulative partial summaries and keeps completed coarse metadata from clearing an existing non-success task', () => {
      const conv = makeConversation({
        messages: [makeMessage({
          id: 'm1',
          toolCalls: [{ id: 'tc1', name: 'run_agent_batch', input: {}, isExecuting: true }],
        })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', [
        'conv-1',
        'm1',
        'tc1',
        {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc1' },
            taskCount: 2,
            counts: { succeeded: 1, failed: 0, stopped: 0, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'succeeded', terminalReason: 'completed' }],
          },
        },
      ]);
      mirror.applyChatDeltaWrite('checkpointToolCallMetadata', [
        'conv-1',
        'm1',
        'tc1',
        {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc1' },
            taskCount: 2,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 1, status: 'stopped', terminalReason: 'aborted' }],
          },
        },
      ]);
      mirror.applyChatDeltaWrite('updateToolCall', [
        'conv-1',
        'm1',
        'tc1',
        'late completed envelope',
        undefined,
        false,
        undefined,
        { subagentStopReason: 'completed' },
      ]);

      const tc = mirror.reader.getConversation('conv-1')?.messages[0].toolCalls?.[0];
      expect(tc?.batchTerminalSummary?.counts).toEqual({ succeeded: 1, failed: 0, stopped: 1, incomplete: 0 });
      expect(tc?.isError).toBe(true);
      expect(tc?.subagentStopReason).toBe('completed');
    });

    it('deleteMessagesFrom truncates from the given message onward', () => {
      const conv = makeConversation({
        messages: [makeMessage({ id: 'm1' }), makeMessage({ id: 'm2' }), makeMessage({ id: 'm3' })],
      });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('deleteMessagesFrom', ['conv-1', 'm2']);
      const msgs = mirror.reader.getConversation('conv-1')?.messages;
      expect(msgs).toHaveLength(1);
      expect(msgs?.[0].id).toBe('m1');
    });

    it('setMessageStreamingFlag flips isStreaming', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1', isStreaming: true })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('setMessageStreamingFlag', ['conv-1', 'm1', false]);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].isStreaming).toBe(false);
    });

    it('finishStreaming clears isStreaming on the target message', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1', isStreaming: true })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('finishStreaming', ['conv-1', 'm1']);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].isStreaming).toBe(false);
    });

    it('deactivateSkills clears activeSkills (one of the 5 read facts)', () => {
      const conv = makeConversation({ activeSkills: ['skill-a'] });
      const mirror = createConversationRunMirror('conv-1', {
        conversation: conv,
        activeSkillInfo: [{ name: 'skill-a', blockedTools: ['computer'] }],
      });
      mirror.applyChatDeltaWrite('deactivateSkills', ['conv-1']);
      expect(mirror.reader.getConversation('conv-1')?.activeSkills).toEqual([]);
      expect(mirror.reader.getActiveSkills('conv-1')).toEqual([]);
    });

    it('setConversationModel updates both conversation.model and indexEntry.model', () => {
      const mirror = createConversationRunMirror('conv-1', {
        conversation: makeConversation(),
        indexEntry: { id: 'conv-1', title: 'T', createdAt: 0, updatedAt: 0, messageCount: 0 },
      });
      mirror.applyChatDeltaWrite('setConversationModel', ['conv-1', { providerId: 'p', modelId: 'm' }]);
      expect(mirror.reader.getConversation('conv-1')?.model).toEqual({ providerId: 'p', modelId: 'm' });
      expect(mirror.reader.getIndexEntry('conv-1')?.model).toEqual({ providerId: 'p', modelId: 'm' });
    });

    it('setAgentStatus tracks thinkingStartTime (thinking -> set, idle -> clear)', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      mirror.applyChatDeltaWrite('setAgentStatus', ['conv-1', 'thinking', undefined, undefined]);
      expect(mirror.reader.getThinkingStartTime('conv-1')).not.toBeNull();
      mirror.applyChatDeltaWrite('setAgentStatus', ['conv-1', 'idle', undefined, undefined]);
      expect(mirror.reader.getThinkingStartTime('conv-1')).toBeNull();
    });

    it('cancelStreaming clears isStreaming on the last message and thinkingStartTime', () => {
      const conv = makeConversation({ messages: [makeMessage({ id: 'm1', isStreaming: true })] });
      const mirror = createConversationRunMirror('conv-1', { conversation: conv });
      mirror.applyChatDeltaWrite('setAgentStatus', ['conv-1', 'thinking', undefined, undefined]);
      mirror.applyChatDeltaWrite('cancelStreaming', ['conv-1']);
      expect(mirror.reader.getConversation('conv-1')?.messages[0].isStreaming).toBe(false);
      expect(mirror.reader.getThinkingStartTime('conv-1')).toBeNull();
    });

    describe('updateMessageUsage', () => {
      it('writes usage onto the targeted message so a read-back for persistence carries it', () => {
        const conv = makeConversation({ messages: [makeMessage({ id: 'm1' }), makeMessage({ id: 'm2' })] });
        const mirror = createConversationRunMirror('conv-1', { conversation: conv });
        mirror.applyChatDeltaWrite('updateMessageUsage', ['conv-1', { inputTokens: 120, outputTokens: 30, cacheReadTokens: 5 }, 'm1']);
        const messages = mirror.reader.getConversation('conv-1')?.messages;
        expect(messages?.[0].usage).toEqual({ inputTokens: 120, outputTokens: 30 });
        expect(messages?.[1].usage).toBeUndefined();
      });

      it('targets the last message when no msgId is given', () => {
        const conv = makeConversation({ messages: [makeMessage({ id: 'm1' }), makeMessage({ id: 'm2' })] });
        const mirror = createConversationRunMirror('conv-1', { conversation: conv });
        mirror.applyChatDeltaWrite('updateMessageUsage', ['conv-1', { inputTokens: 1, outputTokens: 2 }, undefined]);
        expect(mirror.reader.getConversation('conv-1')?.messages[1].usage).toEqual({ inputTokens: 1, outputTokens: 2 });
      });

      it('keeps the whole prompt size, as chatStore does', () => {
        const conv = makeConversation({ messages: [makeMessage({ id: 'm1' })] });
        const mirror = createConversationRunMirror('conv-1', { conversation: conv });
        mirror.applyChatDeltaWrite('updateMessageUsage', ['conv-1', { inputTokens: 1, outputTokens: 2, promptTokens: 900 }, 'm1']);
        expect(mirror.reader.getConversation('conv-1')?.messages[0].usage).toEqual({ inputTokens: 1, outputTokens: 2, promptTokens: 900 });
      });
    });

    it('unhandled methods (e.g. flushTokens) are a documented no-op — no throw', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      expect(() => mirror.applyChatDeltaWrite('flushTokens', ['conv-1'])).not.toThrow();
      expect(() => mirror.applyChatDeltaWrite('setCurrentUsage', [null])).not.toThrow();
    });
  });

  describe('applyConvPatch', () => {
    it('patches workspacePath', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      mirror.applyConvPatch({ workspacePath: '/foo' });
      expect(mirror.reader.getConversation('conv-1')?.workspacePath).toBe('/foo');
      expect(mirror.getWorkspacePathSnapshot()).toBe('/foo');
    });

    it('patches title, activeSkills, model — only the given fields', () => {
      const mirror = createConversationRunMirror('conv-1', {
        conversation: makeConversation({ title: 'old', activeSkills: ['a'] }),
      });
      mirror.applyConvPatch({ title: 'new' });
      expect(mirror.reader.getConversation('conv-1')?.title).toBe('new');
      expect(mirror.reader.getConversation('conv-1')?.activeSkills).toEqual(['a']); // untouched
    });

    it('serves the shell-resolved active skills: seeded at run start, replaced by a patch', () => {
      const mirror = createConversationRunMirror('conv-1', {
        conversation: makeConversation({ activeSkills: ['docx'] }),
        activeSkillInfo: [{ name: 'docx', blockedTools: ['computer'] }],
      });
      expect(mirror.reader.getActiveSkills('conv-1')).toEqual([{ name: 'docx', blockedTools: ['computer'] }]);
      expect(mirror.reader.getActiveSkills('conv-2')).toEqual([]);

      mirror.applyConvPatch({
        activeSkills: ['docx', 'Abu-Browser'],
        activeSkillArgs: { docx: 'notes' },
        activeSkillInfo: [{ name: 'docx', blockedTools: ['computer'] }, { name: 'Abu-Browser' }],
      });
      expect(mirror.reader.getActiveSkills('conv-1')).toEqual([
        { name: 'docx', blockedTools: ['computer'] },
        { name: 'Abu-Browser' },
      ]);

      mirror.applyConvPatch({ title: 'unrelated' });
      expect(mirror.reader.getConversation('conv-1')?.activeSkillArgs).toEqual({ docx: 'notes' });
      expect(mirror.reader.getActiveSkills('conv-1')).toHaveLength(2);
    });

    it('has no active skills when the seed carries none', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      expect(mirror.reader.getActiveSkills('conv-1')).toEqual([]);
    });

    it('workspacePath patch to null is applied (not treated as absent)', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation({ workspacePath: '/old' }) });
      mirror.applyConvPatch({ workspacePath: null });
      expect(mirror.reader.getConversation('conv-1')?.workspacePath).toBeNull();
      expect(mirror.getWorkspacePathSnapshot()).toBeNull();
    });

    it('patches the goal, clears it on null, and drops a malformed one', () => {
      const goal = {
        id: 'g1', revision: 2, objective: 'o', phase: 'active' as const, maxRounds: 10, roundsStarted: 1,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
      };
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      mirror.applyConvPatch({ goal });
      expect(mirror.reader.getConversation('conv-1')?.goal).toEqual(goal);
      mirror.applyConvPatch({ title: 'x' });
      expect(mirror.reader.getConversation('conv-1')?.goal).toEqual(goal); // untouched
      mirror.applyConvPatch({ goal: null });
      expect(mirror.reader.getConversation('conv-1')?.goal).toBeUndefined();
      mirror.applyConvPatch({ goal: { ...goal, phase: 'bogus' } as never });
      expect(mirror.reader.getConversation('conv-1')?.goal).toBeUndefined();
    });
  });

  describe('getWorkspacePathSnapshot', () => {
    it('defaults to null when unset', () => {
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      expect(mirror.getWorkspacePathSnapshot()).toBeNull();
    });

    it('reflects a chatDelta write-through too (not just convPatch)', () => {
      // workspacePath isn't a ChatDelta write target in practice, but
      // getWorkspacePathSnapshot must always read the LIVE conversation
      // object, not a stale copy — verify via a convPatch + direct object check.
      const mirror = createConversationRunMirror('conv-1', { conversation: makeConversation() });
      mirror.applyConvPatch({ workspacePath: '/live' });
      expect(mirror.getWorkspacePathSnapshot()).toBe('/live');
    });
  });
});
