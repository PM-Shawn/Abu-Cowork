import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import { openStore, type Store } from '../store/store';
import {
  answerQuestion, beginOperation, completeOperation, currentWait, decideApproval, enterWait, lookupAnswers, lookupApproval, markUncertain,
  OP_UNDECIDED, pendingItems, resolveOutcome,
} from './waits';

const scratch = path.join(process.cwd(), '.agent');
let store: Store | undefined;
let directory: string | undefined;

function setup(): Store {
  directory = mkdtempSync(path.join(scratch, 'waits-'));
  store = openStore(path.join(directory, 'abu.db'), () => 5_000);
  store.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c1', 't', 'cloud', 'running', 0, 0)").run();
  store.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES ('r1', 'c1', 'user', 'running')").run();
  return store;
}

afterEach(() => {
  store?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  store = undefined;
  directory = undefined;
});

const op = {
  runId: 'r1', conversationId: 'c1', toolUseId: 'call-send', toolName: 'http_fetch', inputDigest: 'a'.repeat(64), userText: 'POST https://mail.example/send',
  confirmedText: 'CONFIRMED',
};

/** `ops.begin` that must tell the worker to run the operation; returns its id. */
function execute(db: Store): string {
  const begun = beginOperation(db, op);
  if (begun.kind !== 'execute') throw new Error('Expected the operation to run');
  return begun.opId;
}

describe('waits', () => {
  it('keeps the local step reason in both run.state and conversations.list', () => {
    const db = setup();
    const reason = 'Read the report outside the task folder';
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'localStep', toolUseId: 'read',
      detail: { deviceId: 'd1', tool: 'read_device_file', reason } });
    const wait = currentWait(db, 'r1');
    const event = events['run.state'].parse({ conversationId: 'c1', state: 'waiting', ...wait });
    const list = methods['conversations.list'].result.parse({
      items: [{ id: 'c1', title: 'Report', location: 'cloud', locationCurrent: true, status: 'waiting', updatedAt: 1, contentRevision: 1, ...wait }],
      deletedIds: [], deletedCursor: 0,
    });
    const expected = { waitingFor: 'localStep', pending: { detail: { reason } } };
    expect(event).toMatchObject(expected);
    expect(list.items[0]).toMatchObject(expected);
  });

  it.each(['[[],["PDF"]]', '[["  "],["PDF"]]', '  '])('keeps the wait pending for a missing answer in %s', (answer) => {
    const db = setup();
    const questions = answer.trim() ? [{ question: 'Folder?' }, { question: 'Format?' }] : [{ question: 'Folder?' }];
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'question', toolUseId: 'ask', detail: { payload: { questions } } });
    const pending = pendingItems(db, 'r1');
    const input = { questionId: pending[0].id, revision: pending[0].revision, deviceId: 'laptop' };
    expect(() => answerQuestion(db, { ...input, answer })).toThrow(expect.objectContaining({ code: RpcErrorCode.invalidParams }));
    expect(pendingItems(db, 'r1')).toEqual(pending);
    expect(lookupAnswers(db, 'c1', 'ask')).toBeNull();
    answerQuestion(db, { ...input, answer: questions.length === 1 ? 'Inbox' : '[["(skipped)"],["PDF"]]' });
    expect(pendingItems(db, 'r1')).toEqual([]);
  });

  it('lets only the first of two devices deciding the same approval revision take effect; the other is told it was handled', () => {
    const db = setup();
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'approval', toolUseId: 'call-rm', detail: { toolName: 'run_command', command: 'rm -r build' } });
    const [item] = pendingItems(db, 'r1');
    expect(item).toMatchObject({ kind: 'approval', revision: 0, summary: 'rm -r build' });
    expect(decideApproval(db, { approvalId: item.id, revision: 0, allow: true, deviceId: 'laptop' })).toEqual({ runId: 'r1', conversationId: 'c1' });
    expect(() => decideApproval(db, { approvalId: item.id, revision: 0, allow: false, deviceId: 'desktop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled }));
    expect(lookupApproval(db, 'c1', 'call-rm')).toEqual({ decision: 'allow' });
    expect(() => decideApproval(db, { approvalId: 'missing', revision: 0, allow: true, deviceId: 'laptop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.notFound }));
  });

  it('turns an answer into the choices of the question the worker asked', () => {
    const db = setup();
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'question', toolUseId: 'call-ask', detail: {
      payload: { questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }] },
    } });
    const [item] = pendingItems(db, 'r1');
    expect(item).toMatchObject({ kind: 'question', summary: 'Which folder?' });
    expect(lookupAnswers(db, 'c1', 'call-ask')).toBeNull();
    answerQuestion(db, { questionId: item.id, revision: 0, answer: 'reports', deviceId: 'laptop' });
    expect(lookupAnswers(db, 'c1', 'call-ask')).toEqual({ answers: [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }] });
    expect(() => answerQuestion(db, { questionId: item.id, revision: 0, answer: 'drafts', deviceId: 'desktop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled }));
    expect(pendingItems(db, 'r1')).toEqual([]);
  });

  it.each(['login', 'verification', 'payment'] as const)('requires the displayed browser before completing a %s wait', kind => {
    const db = setup();
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind, toolUseId: 'step',
      detail: { site: 'work.example', targetId: 'tab' } });
    const [item] = pendingItems(db, 'r1');
    expect(() => decideApproval(db, { approvalId: item.id, revision: 0, allow: true, deviceId: 'desktop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.invalidRequest }));
    expect(lookupApproval(db, 'c1', 'step')).toBeNull();
  });

  it('keeps one record when the same wait is entered twice', () => {
    const db = setup();
    for (let index = 0; index < 2; index++) {
      enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'login', toolUseId: 'call-login', detail: { site: 'mail.example' } });
    }
    expect(pendingItems(db, 'r1')).toEqual([expect.objectContaining({ kind: 'login', summary: 'mail.example' })]);
  });

  describe('external operations', () => {
    it('hands back the stored result of a completed operation instead of running it again', () => {
      const db = setup();
      const opId = execute(db);
      completeOperation(db, { runId: 'r1', opId, result: 'SENT' });
      expect(beginOperation(db, op)).toEqual({ kind: 'completed', result: 'SENT' });
    });

    it.each([true, false])('hands back the status %s the tool stated for its result with the stored result', (isError) => {
      const db = setup();
      const opId = execute(db);
      completeOperation(db, { runId: 'r1', opId, result: 'Error: invalid field', isError });
      expect(beginOperation(db, op)).toEqual({ kind: 'completed', result: 'Error: invalid field', isError });
    });

    it('refuses an operation that started and nobody settled', () => {
      const db = setup();
      execute(db);
      expect(() => beginOperation(db, op)).toThrow(expect.objectContaining({ code: OP_UNDECIDED }));
    });

    it('settles an uncertain operation with each of the three choices', () => {
      const db = setup();
      const opId = execute(db);
      markUncertain(db, opId);
      const [item] = pendingItems(db, 'r1');
      expect(item).toMatchObject({ kind: 'outcome', id: opId, summary: 'POST https://mail.example/send' });

      resolveOutcome(db, { opId, revision: item.revision, choice: 'completed' });
      expect(beginOperation(db, op)).toEqual({ kind: 'completed', result: 'CONFIRMED', userConfirmed: true });
      expect(beginOperation(db, { ...op, confirmedText: 'CONFIRMED_IN_ANOTHER_LANGUAGE' })).toEqual({ kind: 'completed', result: 'CONFIRMED_IN_ANOTHER_LANGUAGE', userConfirmed: true });
      expect(() => resolveOutcome(db, { opId, revision: item.revision, choice: 'retry' }))
        .toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled }));
      db.close();
      store = openStore(path.join(directory!, 'abu.db'), () => 5_000);
      expect(beginOperation(store, op)).toEqual({ kind: 'completed', result: 'CONFIRMED', userConfirmed: true });
    });

    it('starts an operation the person chose to run again over and records its new result', () => {
      const db = setup();
      const opId = execute(db);
      markUncertain(db, opId);
      resolveOutcome(db, { opId, revision: pendingItems(db, 'r1')[0].revision, choice: 'retry' });
      expect(beginOperation(db, op)).toEqual({ kind: 'execute', opId });
      completeOperation(db, { runId: 'r1', opId, result: 'SENT_AGAIN' });
      expect(beginOperation(db, op)).toEqual({ kind: 'completed', result: 'SENT_AGAIN' });
    });

    it('turns the started operation into an uncertain one when the worker cannot tell its outcome', () => {
      const db = setup();
      const opId = execute(db);
      enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'outcome', toolUseId: 'call-send', detail: {} });
      expect(pendingItems(db, 'r1')).toEqual([expect.objectContaining({ kind: 'outcome', id: opId })]);
      expect(() => enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'outcome', toolUseId: 'call-none', detail: {} })).toThrow('No started operation');
    });

    it('forgets the started operation of a step that waits for a computer, so it runs once the computer can take it', () => {
      const db = setup();
      execute(db);
      enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'localStep', toolUseId: 'call-send', detail: { deviceId: 'd1', tool: 'send_mail', input: {}, reason: 'Mail' } });
      expect(pendingItems(db, 'r1')).toEqual([expect.objectContaining({ kind: 'localStep' })]);
      expect(beginOperation(db, op)).toEqual({ kind: 'execute', opId: expect.any(String) });
    });

    it('refuses a result for an operation that is not running and a tool use recorded with another input', () => {
      const db = setup();
      const opId = execute(db);
      completeOperation(db, { runId: 'r1', opId, result: 1 });
      expect(() => completeOperation(db, { runId: 'r1', opId, result: 2 })).toThrow('not waiting for its result');
      expect(() => beginOperation(db, { ...op, inputDigest: 'b'.repeat(64) })).toThrow('recorded with another input');
    });
  });
});
