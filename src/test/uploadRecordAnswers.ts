import type { UploadRecord } from '@/core/cloud/uploadRecords';

type Answers = Record<string, (request: Record<string, unknown>) => unknown>;

/** The main process of a computer that has asked the server nothing and keeps no message. */
export const NO_RECORDS: Answers = {
  'operations.list': () => [], 'operations.offers': () => [], 'operations.copies': () => [], 'operations.hadOther': () => false, 'operations.ran': () => false, 'operations.shown': () => ({ over: [], offered: false }), 'operations.forget': () => null,
  'inputs.list': () => [], 'inputs.owners': () => [],
};

/** `__ABU_SHELL__` with that main process. */
export const recordlessShell = () => ({
  cloud: async (action: string, request: Record<string, unknown> = {}) => {
    const answer = NO_RECORDS[action];
    if (!answer) throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: answer(request) };
  },
});

const requestId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The request that gives up the task of a record the fakes mark `abandoning` after `creating`. */
export const ABANDON_REQUEST_ID = '00000000-0000-4000-8000-0000000000ab';

/**
 * `upload.update` of the main process: a record being given up takes no change, and a record whose
 * task was asked for gets the request that gives the task up when it is marked `abandoning`.
 */
export function updatedUploadRecord(record: UploadRecord, patch: object): UploadRecord {
  if (record.state === 'abandoning') throw new Error('The upload is being given up');
  const next: UploadRecord = { ...record, ...patch };
  return next.state === 'abandoning' && next.creating ? { ...next, abandonRequestId: ABANDON_REQUEST_ID } : next;
}

/**
 * The main process's upload records in `records`, as `electron/cloud/transfer.cjs` keeps them, for
 * a task that sends nothing: `upload.prepare` keeps one (a folder or attachments are not read
 * here), `upload.update` changes one that is not being given up, `upload.created` and
 * `upload.forget` remove one. Request ids start at `firstId`.
 */
export function uploadRecordAnswers(records: UploadRecord[] = [], firstId = 100): Answers {
  let prepared = 0;
  const find = (request: Record<string, unknown>) => {
    const index = records.findIndex((entry) => entry.clientRequestId === request.clientRequestId);
    if (index < 0) throw new Error('Unknown cloud upload');
    return index;
  };
  return {
    'upload.prepare': (request) => {
      if (request.workspace === undefined) throw new Error('This fake keeps only tasks that send nothing');
      const base = firstId + prepared * 3;
      prepared += 1;
      const record: UploadRecord = {
        kind: 'upload', clientRequestId: requestId(base), serverId: String(request.serverId), scan: null,
        workspace: request.workspace as UploadRecord['workspace'], task: request.task as UploadRecord['task'],
        ...(request.localConversationId ? { localConversationId: String(request.localConversationId) } : {}),
        ...(request.messageId ? { messageId: String(request.messageId) } : {}),
        commitRequestId: requestId(base + 1), createRequestId: requestId(base + 2), putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
      };
      records.push(record);
      return { ...record };
    },
    'upload.list': () => records.map((entry) => ({ ...entry })),
    'upload.update': (request) => {
      const index = find(request);
      records[index] = updatedUploadRecord(records[index]!, request.patch as object);
      return { ...records[index]! };
    },
    'upload.created': (request) => { records.splice(find(request), 1); return null; },
    'upload.forget': (request) => { records.splice(find(request), 1); return null; },
  };
}
