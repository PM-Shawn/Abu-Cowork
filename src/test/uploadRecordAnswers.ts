import type { UploadRecord } from '@/core/cloud/uploadRecords';

type Answers = Record<string, (request: Record<string, unknown>) => unknown>;

const requestId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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
      if (records[index]!.state === 'abandoning') throw new Error('The upload is being given up');
      records[index] = { ...records[index]!, ...(request.patch as object) };
      return { ...records[index]! };
    },
    'upload.created': (request) => { records.splice(find(request), 1); return null; },
    'upload.forget': (request) => { records.splice(find(request), 1); return null; },
  };
}
