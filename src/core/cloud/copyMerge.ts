/** What a conversation of the server shows from one snapshot: the messages of its files, and those that wait. */
import { actionsFor, type ConversationSnapshot, type InputAction, type InputRecord } from '@abu/protocol';
import { projectLedger } from '@/core/session/ledgerReader';
import type { CloudConversationState, CloudCopy } from '@/stores/cloudTaskStore';
import type { Message } from '@/types';
import type { ImageEditRequest } from '@/types/media';

/** The message of the active run while no worker has saved it, which the files lack. */
function startedMessage({ files, run, records, positions }: ConversationSnapshot, edit?: ImageEditRequest): Message | undefined {
  const record = records.find(({ messageId }) => messageId === run);
  const position = positions.find(({ messageId }) => messageId === run);
  if (!record?.body || record.hidden || position?.runId === undefined) return undefined;
  const { messages } = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) });
  if (messages.some(({ id }) => id === record.messageId)) return undefined;
  return {
    id: record.messageId, role: 'user', content: record.body.content, timestamp: record.body.timestamp, loopId: position.runId, runState: 'pending',
    ...(edit && { imageEditRequest: edit }),
  };
}

/** The files with the message of the active run among them. `edit` is the image edit that message submits. */
export function copyFiles(snapshot: ConversationSnapshot, edit?: ImageEditRequest): ConversationSnapshot['files'] {
  const { files } = snapshot;
  const started = startedMessage(snapshot, edit);
  if (!started) return files;
  const ledger = files['messages.jsonl'];
  return { ...files, 'messages.jsonl': `${ledger}${ledger && !ledger.endsWith('\n') ? '\n' : ''}${JSON.stringify(started)}\n` };
}

/** A message that waits on the server, as the list above the message field shows it. */
export type WaitingRow = NonNullable<CloudConversationState['queuedInputs']>[number] & {
  /** The server's record, once a snapshot has it. */
  record?: InputRecord;
  /** Nothing but `drop` until the record is here. */
  actions: InputAction[];
  /** Its run could not be prepared and is tried again later. */
  startsAgain?: true;
};

/** The pictures of an image edit; the message field cannot hold the edit they belong to. */
const editsImage = ({ attachments }: InputRecord) => attachments.some(({ name }) => /^image-edit-/u.test(name));

/** The message whose run is prepared again later. The server lists it as the one of the run. */
function startsAgain({ status, activeInputId }: Waiting, copy: CloudCopy | undefined) {
  const wait = copy?.preparation.message;
  if (status !== 'queued' || wait?.retryAt === undefined || wait.messageId !== activeInputId) return [];
  const body = copy!.records.find(({ messageId }) => messageId === activeInputId)?.body;
  return body ? [{ id: activeInputId, text: body.content, timestamp: body.timestamp, startsAgain: true as const }] : [];
}

type Waiting = Pick<CloudConversationState, 'queuedInputs' | 'status' | 'activeInputId'>;

/**
 * The list follows `state`, which each change of the queue brings; the last snapshot tells what
 * each message is. `canSend`: the conversation takes a message now.
 */
export function waitingRows(state: Waiting, copy: CloudCopy | undefined, canSend: boolean): WaitingRow[] {
  return [...startsAgain(state, copy), ...(state.queuedInputs ?? [])].map((item: Omit<WaitingRow, 'actions'>) => {
    const record = copy?.records.find(({ messageId }) => messageId === item.id);
    const position = copy?.positions.find(({ messageId }) => messageId === item.id);
    // A snapshot from before the last change of this message says nothing about it.
    if (!record?.body || !position || (record.fact === 'mayHaveRun') !== !!item.mayHaveRun) return { ...item, actions: ['drop'] };
    const actions = actionsFor(record, { at: 'cloud', state: position.state, stopping: position.stopping, canSend });
    return { ...item, record, actions: actions.filter(action => action !== 'return' || !editsImage(record)) };
  });
}
