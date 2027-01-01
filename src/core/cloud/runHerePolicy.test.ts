import { describe, expect, it } from 'vitest';
import { newOperation, nowOf } from '@/test/cloudOperations';
import type { OperationEnd } from './operationRounds';
import type { Operation } from './operations';
import { evidenceOf, runHerePolicy } from './runHerePolicy';

const end = (kind: 'createTask' | 'revoke', outcome?: OperationEnd['outcome']): OperationEnd =>
  ({ op: newOperation(kind, 1) as Operation, outcome, isNew: true });
const created = (fact: string, now: Parameters<typeof nowOf>[0]) =>
  end('createTask', { accepted: true, answer: { record: { fact } }, now: nowOf(now) });
const withdrawn = (input: string, now: Parameters<typeof nowOf>[0] = {}) =>
  end('revoke', { accepted: true, answer: { input, conversation: 'kept' }, now: nowOf(now) });

describe('what is known of a task in the cloud, and what follows for this computer', () => {
  it.each([
    ['nothing left this computer', end('revoke'), true, { action: 'runHere' }],
    ['the request never arrived and the person waits', withdrawn('neverReceived'), true, { action: 'runHere' }],
    ['the request never arrived and nobody waits', withdrawn('neverReceived'), false, { action: 'offerRunHere' }],
    ['the message was taken back and nobody waits', withdrawn('withdrawn'), false, { action: 'offerRunHere' }],
    ['the server refused the late request', end('createTask', { accepted: false, answer: { code: -32014 } }), false, { action: 'offerRunHere' }],
    ['the task is there', created('never', { writer: 'cloud' }), true, { action: 'showCloudTask' }],
    ['the task began before the person took it back', withdrawn('committed', { writer: 'cloud' }), true, { action: 'showCloudTask' }],
    ['the task came back to this computer', withdrawn('committed', { writer: 'caller' }), true, { action: 'showCloudTask' }],
    ['the task went on at another computer', withdrawn('committed', { writer: 'other', deviceName: 'Laptop' }), true,
      { action: 'explain', notice: 'continuedElsewhere', deviceName: 'Laptop' }],
    ['the task ran and was deleted', withdrawn('committed', { writer: 'none', deleted: true }), true, { action: 'explain', notice: 'ranThenDeleted' }],
    ['the task was deleted before it ran', created('never', { writer: 'none', deleted: true }), false, { action: 'offerRunHere' }],
    ['the task may have run and was deleted', created('mayHaveRun', { writer: 'none', deleted: true }), false, { action: 'explain', notice: 'ranThenDeleted' }],
  ] as const)('%s', (_name, ended, waiting, decision) => {
    expect(runHerePolicy(evidenceOf(ended, waiting))).toEqual(decision);
  });

  it('asks the person before a run nobody can check, and says so when the server is busy', () => {
    expect(runHerePolicy({ kind: 'unconfirmed', reason: 'offline' })).toEqual({ action: 'confirmForceRunHere' });
    expect(runHerePolicy({ kind: 'unconfirmed', reason: 'busy' })).toEqual({ action: 'explain', notice: 'notConfirmedYet' });
  });
});
