import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import { openStore, type Store } from '../store/store';
import {
  answerQuestion, beginOperation, completeOperation, currentWait, decideApproval, enterWait, lookupAnswers, lookupApproval, lookupOperation, markUncertain,
  OP_UNDECIDED, pendingItems, resolveOutcome, waitsForPerson,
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
  const command = { toolName: 'run_command', inputDigest: 'a'.repeat(64) };
  const question = { toolName: 'ask_user_question', inputDigest: 'b'.repeat(64) };

  it.each(['allowed', 'denied', 'pending'])('requires confirmation for a legacy %s command', state => {
    const db = setup();
    const wait = { runId: 'r1', conversationId: 'c1', kind: 'approval' as const, toolUseId: 'cmd' };
    const detail = { toolName: command.toolName, command: 'rm -f note.txt' };
    enterWait(db, { ...wait, detail });
    const first = pendingItems(db, 'r1')[0];
    if (state !== 'pending') decideApproval(db, { approvalId: first.id, revision: 0, allow: state === 'allowed', deviceId: 'pc' });
    expect(lookupApproval(db, 'r1', 'cmd', command)).toEqual({ decision: 'confirm' });
    enterWait(db, { ...wait, detail: { ...detail, ...command } });
    expect(pendingItems(db, 'r1')[0].id).not.toBe(first.id);
    expect(lookupApproval(db, 'r1', 'cmd', command)).toEqual({ decision: 'confirm' });
    expect(lookupApproval(db, 'r1', 'cmd', { ...command, inputDigest: question.inputDigest })).toBeNull();
    db.db.prepare("UPDATE approvals SET state='cancelled' WHERE state='pending'").run();
    expect(lookupApproval(db, 'r1', 'cmd', command)).toBeNull();
  });

  it('recognizes the pending browser action by the saved call during recovery', () => {
    const db = setup();
    const inputDigest = 'c'.repeat(64);
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'approval', toolUseId: 'browser:' + inputDigest,
      detail: { toolName: 'abu-browser__click', inputDigest } });
    expect(waitsForPerson(db, 'r1', 'browser')).toBe(true);
    expect(waitsForPerson(db, 'r1', 'browse')).toBe(false);
  });

  it('keeps a browser decision bound to the action digest already in its id', () => {
    const db = setup();
    const toolName = 'abu-browser__click';
    const inputDigest = 'd'.repeat(64);
    const toolUseId = 'browser:' + inputDigest;
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'approval', toolUseId, detail: { toolName, site: 'example.com' } });
    expect(waitsForPerson(db, 'r1', 'browser')).toBe(true);
    decideApproval(db, { approvalId: pendingItems(db, 'r1')[0].id, revision: 0, allow: true, deviceId: 'pc' });
    expect(lookupApproval(db, 'r1', toolUseId, { toolName, inputDigest })).toEqual({ decision: 'allow' });
    expect(lookupApproval(db, 'r1', toolUseId, { toolName, inputDigest: 'e'.repeat(64) })).toBeNull();
    expect(lookupApproval(db, 'r1', toolUseId, { ...command, inputDigest })).toBeNull();
  });

  it('asks again for an answer saved without a digest and uses the new answer', () => {
    const db = setup();
    const detail = { payload: { questions: [{ question: 'Scope?' }] } };
    const wait = { runId: 'r1', conversationId: 'c1', kind: 'question' as const, toolUseId: 'ask' };
    enterWait(db, { ...wait, detail });
    answerQuestion(db, { questionId: pendingItems(db, 'r1')[0].id, revision: 0, answer: 'A', deviceId: 'pc' });
    expect(lookupAnswers(db, 'r1', 'ask', question)).toBeNull();
    enterWait(db, { ...wait, detail: { ...question, ...detail } });
    answerQuestion(db, { questionId: pendingItems(db, 'r1')[0].id, revision: 0, answer: 'B', deviceId: 'pc' });
    expect(lookupAnswers(db, 'r1', 'ask', question)).toMatchObject({ answers: [{ selected: ['B'] }] });
  });

  it('shows the directory on a pending command whose display lacked it', () => {
    const db = setup();
    const wait = { runId: 'r1', conversationId: 'c1', kind: 'approval' as const, toolUseId: 'cmd' };
    const detail = { ...command, command: 'rm -f note.txt' };
    enterWait(db, { ...wait, detail });
    enterWait(db, { ...wait, detail: { ...detail, cwd: '/workspace/sub' } });
    expect(pendingItems(db, 'r1')).toMatchObject([{ detail: { cwd: '/workspace/sub' } }]);
  });

  it('replaces a conflicting pending command and binds only the latest decision to its input', () => {
    const db = setup();
    const wait = { runId: 'r1', conversationId: 'c1', kind: 'approval' as const, toolUseId: 'call_0' };
    enterWait(db, { ...wait, detail: { ...command, command: 'rm first' } });
    const [first] = pendingItems(db, 'r1');
    const other = { ...command, inputDigest: 'c'.repeat(64) };
    enterWait(db, { ...wait, detail: { ...other, command: 'rm second' } });
    expect(pendingItems(db, 'r1')).toMatchObject([{ summary: 'rm second' }]);
    expect(() => decideApproval(db, { approvalId: first.id, revision: 0, allow: true, deviceId: 'pc' })).toThrow();
    decideApproval(db, { approvalId: pendingItems(db, 'r1')[0].id, revision: 0, allow: true, deviceId: 'pc' });
    expect(lookupApproval(db, 'r1', 'call_0', command)).toBeNull();
    expect(lookupApproval(db, 'r1', 'call_0', { ...other, toolName: 'write_file' })).toBeNull();
    expect(lookupApproval(db, 'r1', 'call_0', other)).toEqual({ decision: 'allow' });
  });

  it('replaces a different question but accepts a changed display language for the same arguments', () => {
    const db = setup();
    const ask = (inputDigest: string, text: string) => enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'question',
      toolUseId: 'ask', detail: { ...question, inputDigest, payload: { questions: [{ question: text }] } } });
    ask('a'.repeat(64), 'Source?');
    const [first] = pendingItems(db, 'r1');
    ask(question.inputDigest, 'Destination?');
    const [second] = pendingItems(db, 'r1');
    expect(second.id).not.toBe(first.id);
    ask(question.inputDigest, 'Destination du fichier ?');
    expect(pendingItems(db, 'r1')).toEqual([second]);
    expect(() => answerQuestion(db, { questionId: first.id, revision: 0, answer: 'A', deviceId: 'pc' })).toThrow();
    answerQuestion(db, { questionId: second.id, revision: 0, answer: 'B', deviceId: 'pc' });
    expect(lookupAnswers(db, 'r1', 'ask', question)).toMatchObject({ answers: [{ selected: ['B'] }] });
    expect(lookupAnswers(db, 'r1', 'ask', { ...question, toolName: 'update_memory' })).toBeNull();
    expect(lookupAnswers(db, 'r1', 'ask', { ...question, inputDigest: 'a'.repeat(64) })).toBeNull();
  });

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
    expect(lookupAnswers(db, 'r1', 'ask', question)).toBeNull();
    answerQuestion(db, { ...input, answer: questions.length === 1 ? 'Inbox' : '[["(skipped)"],["PDF"]]' });
    expect(pendingItems(db, 'r1')).toEqual([]);
  });

  it('lets only the first of two devices deciding the same approval revision take effect; the other is told it was handled', () => {
    const db = setup();
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'approval', toolUseId: 'call-rm', detail: { ...command, command: 'rm -r build' } });
    const [item] = pendingItems(db, 'r1');
    expect(item).toMatchObject({ kind: 'approval', revision: 0, summary: 'rm -r build' });
    expect(decideApproval(db, { approvalId: item.id, revision: 0, allow: true, deviceId: 'laptop' })).toEqual({ runId: 'r1', conversationId: 'c1' });
    expect(() => decideApproval(db, { approvalId: item.id, revision: 0, allow: false, deviceId: 'desktop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled }));
    expect(lookupApproval(db, 'r1', 'call-rm', command)).toEqual({ decision: 'allow' });
    expect(lookupApproval(db, 'r1', 'call-rm')).toBeNull();
    expect(() => decideApproval(db, { approvalId: 'missing', revision: 0, allow: true, deviceId: 'laptop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.notFound }));
  });

  it('turns an answer into the choices of the question the worker asked', () => {
    const db = setup();
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'question', toolUseId: 'call-ask', detail: {
      ...question,
      payload: { questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }] },
    } });
    const [item] = pendingItems(db, 'r1');
    expect(item).toMatchObject({ kind: 'question', summary: 'Which folder?' });
    expect(lookupAnswers(db, 'r1', 'call-ask', question)).toBeNull();
    answerQuestion(db, { questionId: item.id, revision: 0, answer: 'reports', deviceId: 'laptop' });
    expect(lookupAnswers(db, 'r1', 'call-ask', question)).toEqual({ answers: [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }] });
    expect(() => answerQuestion(db, { questionId: item.id, revision: 0, answer: 'drafts', deviceId: 'desktop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled }));
    expect(pendingItems(db, 'r1')).toEqual([]);
  });

  it('keeps a closed question and one answered in the message field apart from one nobody answered', () => {
    const db = setup();
    const ask = (toolUseId: string, payload: Record<string, unknown> = {}) => {
      enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'question', toolUseId, detail: {
        ...question, payload: { questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }] }], ...payload },
      } });
      return { questionId: pendingItems(db, 'r1')[0].id, revision: 0, deviceId: 'laptop' };
    };
    answerQuestion(db, { ...ask('closed'), answer: null });
    expect(lookupAnswers(db, 'r1', 'closed', question)).toEqual({ answers: null });
    answerQuestion(db, { ...ask('written'), answer: { chatReply: 'Use both' } });
    expect(lookupAnswers(db, 'r1', 'written', question)).toEqual({ answers: [], chatReply: 'Use both' });
    const plan = ask('plan', { confirm: true });
    expect(() => answerQuestion(db, { ...plan, answer: { chatReply: 'Go on' } }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.invalidParams }));
    expect(lookupAnswers(db, 'r1', 'plan', question)).toBeNull();
  });

  it.each(['login', 'verification', 'payment'] as const)('requires the displayed browser before completing a %s wait', kind => {
    const db = setup();
    enterWait(db, { runId: 'r1', conversationId: 'c1', kind, toolUseId: 'step',
      detail: { site: 'work.example', targetId: 'tab' } });
    const [item] = pendingItems(db, 'r1');
    expect(() => decideApproval(db, { approvalId: item.id, revision: 0, allow: true, deviceId: 'desktop' }))
      .toThrow(expect.objectContaining({ code: RpcErrorCode.invalidRequest }));
    expect(lookupApproval(db, 'r1', 'step')).toBeNull();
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

    it('finds a finished operation by the arguments the model gave, and nothing else', () => {
      const db = setup();
      const argumentsDigest = 'c'.repeat(64);
      const lookup = { runId: 'r1', conversationId: 'c1', toolUseId: op.toolUseId, toolName: op.toolName, argumentsDigest, confirmedText: 'CONFIRMED' };
      expect(lookupOperation(db, lookup)).toBeNull();
      const begun = beginOperation(db, { ...op, argumentsDigest });
      const { opId } = begun as { opId: string };
      expect(lookupOperation(db, lookup)).toBeNull();
      markUncertain(db, opId);
      expect(lookupOperation(db, lookup)).toBeNull();
      resolveOutcome(db, { opId, revision: pendingItems(db, 'r1')[0].revision, choice: 'completed' });
      expect(lookupOperation(db, lookup)).toEqual({ result: 'CONFIRMED', userConfirmed: true });
      db.db.prepare("UPDATE external_ops SET state = 'started', resolution = NULL WHERE id = ?").run(opId);
      completeOperation(db, { runId: 'r1', opId, result: 'SENT', isError: false });
      expect(lookupOperation(db, lookup)).toEqual({ result: 'SENT', isError: false });
      for (const other of [{ runId: 'r2' }, { conversationId: 'c2' }, { toolUseId: 'another' }, { toolName: 'another' }, { argumentsDigest: 'd'.repeat(64) }]) {
        expect(lookupOperation(db, { ...lookup, ...other })).toBeNull();
      }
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

    it('raises the revision each time a step starts over, waits for the computer included', () => {
      const db = setup();
      const opId = execute(db);
      const revision = () => Number(db.db.prepare('SELECT revision FROM external_ops WHERE id = ?').get(opId)!.revision);
      markUncertain(db, opId);
      resolveOutcome(db, { opId, revision: revision(), choice: 'retry' });
      expect(beginOperation(db, op)).toEqual({ kind: 'execute', opId });
      const second = revision();
      enterWait(db, { runId: 'r1', conversationId: 'c1', kind: 'localStep', toolUseId: 'call-send', detail: { deviceId: 'd1', tool: 'send_mail', input: {}, reason: 'Mail' } });
      expect(pendingItems(db, 'r1')).toEqual([expect.objectContaining({ kind: 'localStep' })]);
      expect(beginOperation(db, op)).toEqual({ kind: 'execute', opId });
      expect(revision()).toBeGreaterThan(second);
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
