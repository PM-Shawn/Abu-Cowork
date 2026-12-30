import { describe, expect, it } from 'vitest';
import type { Message } from '@/types';
import { projectLedger } from './ledgerReader';
import { placeResults, savedResultNames } from './movedResults';
import { MISSING_NOTE, readToolResultFileReference, SPILL_NOTE_ENDING } from './toolResultFileReference';

const note = (path: string) => `Preview\n\n[The full output (140000 characters) is saved at ${path}. ${SPILL_NOTE_ENDING}`;
const here = (name: string) => note(`/app/conversations/here/results/${name}.txt`);
const PLACE = { conversationId: 'here', directory: '/data/conversations/there/results' };

const user = { id: 'user-1', role: 'user', content: `Look at ${here('quoted')}`, timestamp: 1 };
const reply = (id: string, more: Partial<Message>) => ({ id, role: 'assistant', content: 'Done', timestamp: 2, ...more });
const call = (id: string, result: string, more = {}) => ({ id, name: 'run_command', input: {}, result, ...more });
const step = (content: string, more = {}) => ({
  id: 'step', type: 'tool', label: 'Run', status: 'completed', toolName: 'run_command',
  detailBlocks: [{ id: 'block', title: 'Output', type: 'text', content }], ...more,
});
const ledgerOf = (...messages: object[]) => messages.map(message => JSON.stringify(message) + '\n').join('');
const records = (ledger: string, snapshot: Record<string, unknown> | null = null) => ({ 'messages.jsonl': ledger, 'stream-snapshot.json': snapshot });
const messagesOf = ({ 'messages.jsonl': ledgerText, 'stream-snapshot.json': snapshot }: ReturnType<typeof records>) =>
  projectLedger({ ledgerText, snapshotText: snapshot && JSON.stringify(snapshot) }).messages;

describe('the saved results of a conversation that moves', () => {
  const full = records(ledgerOf(user, reply('reply-1', {
    toolCalls: [call('a', here('one'), { fullResultRef: { relPath: 'results/one.txt' } }), call('b', 'short')],
    toolCallsForContext: [call('a', here('one')), call('c', '[session-memory:old] Preview')],
    executionSteps: [step('plain', { childSteps: [step(here('nested'))] })],
  } as never)));

  it('names each result the records refer to once, and nothing a person wrote', () => {
    expect(savedResultNames(full, 'here').sort()).toEqual(['nested.txt', 'old.txt', 'one.txt']);
    // A note without its record belongs to the conversation its path names.
    expect(savedResultNames(records(ledgerOf(reply('reply-1', { toolCallsForContext: [call('a', here('one'))] } as never))), 'other')).toEqual([]);
  });

  it('names the results of a reply that is only in the stream snapshot', () => {
    const message = reply('reply-2', { toolCalls: [call('a', here('late'))] } as never);
    expect(savedResultNames(records('', { version: 2, entries: [{ message, stamp: 0 }] }), 'here')).toEqual(['late.txt']);
    expect(savedResultNames(records('', { version: 1, messages: [message] }), 'here')).toEqual(['late.txt']);
  });

  it('writes the new place of each result, and leaves the other lines as they were', () => {
    const placed = placeResults(full, { ...PLACE, held: new Set(['one.txt', 'nested.txt', 'old.txt']) });
    expect(placed['messages.jsonl'].split('\n')[0]).toBe(full['messages.jsonl'].split('\n')[0]);
    const [, { toolCalls, toolCallsForContext, executionSteps }] = messagesOf(placed);
    expect(readToolResultFileReference(toolCalls![0].result!, 'there')).toEqual({ relPath: 'results/one.txt' });
    expect(toolCalls![0].result).toContain('/data/conversations/there/results/one.txt');
    expect(toolCalls![0].fullResultRef).toEqual({ relPath: 'results/one.txt' });
    expect(toolCalls![1]).toEqual(call('b', 'short'));
    expect(toolCallsForContext!.map(({ fullResultRef }) => fullResultRef)).toEqual([{ relPath: 'results/one.txt' }, { relPath: 'results/old.txt' }]);
    expect(executionSteps![0].childSteps![0].detailBlocks![0].content).toContain('/data/conversations/there/results/nested.txt');
    expect(savedResultNames(placed, 'there').sort()).toEqual(['nested.txt', 'old.txt', 'one.txt']);
  });

  it('says that a result without its file is unavailable, and keeps saying so on the next move', () => {
    const placed = placeResults(full, { ...PLACE, held: new Set(['one.txt']) });
    const [, { toolCallsForContext, executionSteps }] = messagesOf(placed);
    expect(toolCallsForContext![1]).toMatchObject({ result: expect.stringContaining(MISSING_NOTE), fullResultRef: { relPath: 'results/old.txt', missing: true } });
    expect(executionSteps![0].childSteps![0].detailBlocks![0].content).toContain(MISSING_NOTE);
    expect(savedResultNames(placed, 'there')).toEqual(['one.txt']);
    const again = placeResults(placed, { conversationId: 'there', directory: PLACE.directory, held: new Set(['one.txt', 'old.txt']) });
    expect(messagesOf(again)[1].toolCallsForContext![1]).toEqual(toolCallsForContext![1]);
  });

  it('never names a file outside the results', () => {
    const outside = records(ledgerOf(reply('reply-1', { toolCalls: [call('a', 'Preview', { fullResultRef: { relPath: '../results/x.txt' } })] } as never)));
    expect(savedResultNames(outside, 'here')).toEqual([]);
    const [{ toolCalls }] = messagesOf(placeResults(outside, { ...PLACE, held: new Set(['x.txt']) }));
    expect(toolCalls![0].fullResultRef!.missing).toBe(true);
  });

  it.each([['longer', '/data/a-directory-with-a-much-longer-name/conversations/there/results'], ['shorter', '/d/there/results']])(
    'keeps a reply that is ahead of the ledger when the lines get %s', (_length, directory) => {
      const saved = ledgerOf(user, reply('reply-1', { toolCalls: [call('a', here('one'))] } as never), reply('reply-2', { content: 'Begun' }));
      const newer = reply('reply-2', { content: 'Begun and gone on' });
      const before = records(saved, { version: 2, ledgerBytes: saved.length, entries: [{ message: newer, stamp: saved.length }] });
      const placed = placeResults(before, { ...PLACE, directory, held: new Set(['one.txt']) });
      expect(messagesOf(placed)[2].content).toBe('Begun and gone on');
      const later = { ...placed, 'messages.jsonl': placed['messages.jsonl'] + ledgerOf(reply('reply-2', { content: 'Complete' })) };
      expect(messagesOf(later)[2].content).toBe('Complete');
    });
});
