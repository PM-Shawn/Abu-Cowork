/**
 * 「{title}（这台电脑上的副本）」: what this computer has of a conversation and the server data it is
 * connected to now does not have, saved as a conversation of its own. It holds the messages in their
 * order, the messages that wait for the person and the goal, paused. Nothing in it runs by itself.
 *
 * The main process keeps the id of a copy from its first step on until it is finished
 * (`operations.openCopy`, `operations.closeCopy`), so an interrupted one goes on under that id.
 */
import { appDataDir, join } from '@tauri-apps/api/path';
import type { InputRecord } from '@abu/protocol';
import type { QueuedInput } from '@/core/agent/userInputQueue';
import { goalRef, type GoalState } from '@/core/goal/goalTypes';
import { pauseGoal } from '@/core/goal/goalTransitions';
import { rendererConversationFs as fs } from '@/core/session/conversationFsRenderer';
import { createConversationPaths } from '@/core/session/conversationPaths';
import {
  flushIndex, flushStreamSnapshots, flushWrites, loadIndex, loadMessages, updateIndexEntry,
} from '@/core/session/conversationStorage';
import type { ConversationMeta } from '@/core/session/conversationWriter';
import { projectLedger } from '@/core/session/ledgerReader';
import { collectAnsweredLoopIds, UNFINISHED_RUN_STATES } from '@/core/session/loadedMessageSanitizer';
import { changeMessages, placeResults, savedResultNames } from '@/core/session/movedResults';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { Message, ServerData } from '@/types';
import { invokeCloud } from './bridge';
import { readConversationFiles } from './conversationMirror';
import { sameLine, type DataLine } from './dataLine';
import { serverConversationId } from './handoffStore';
import { installFiles } from './localCopy';
import { composerIsEmpty, editedOffer, emptyField, saveEdits, taskOfField, taskOfQueued } from './messageEdits';
import { operationsChanged } from './operationRounds';
import { goesWithCopy, isOnLine, movedPaths, type CopyDraft, type LocalOffer, type OpenCopy, type PresentLine } from './operations';
import { isServerStarted } from './serverStartedRecord';

interface Folders { from: string; to: string }
type Files = Pick<Awaited<ReturnType<typeof readConversationFiles>>, 'messages.jsonl' | 'stream-snapshot.json' | 'checkpoint.json'>;

/** What the server has of the conversation now, by message id. */
interface Held {
  messages: readonly string[];
  /** The messages it has a record of. */
  inputs: readonly string[];
}
const NOTHING: Held = { messages: [], inputs: [] };

interface CopyRequest {
  /** The server data this computer has now. */
  present: PresentLine;
  /** The conversation leaves this computer, and all that waits in it goes along. */
  all?: true;
  /** What the server has of it, when something is about to take the place of what is here. */
  held?: Held;
  /** The messages of its queue on this computer, which stops writing it. */
  queue?: readonly QueuedInput[];
}

const writtenHere = (entry: Pick<ConversationMeta, 'readOnly' | 'importedFrom'>) => !entry.readOnly || entry.importedFrom !== undefined;

/** Whether `now` has every one of `kept`, in the same order. */
function hasAll(now: readonly string[], kept: readonly string[]): boolean {
  let at = 0;
  for (const id of now) if (id === kept[at]) at++;
  return at === kept.length;
}

const idsOf = (messages: readonly { id: string }[]) => messages.map(({ id }) => id);

/** The server data the conversation was last read from; undefined for one that was not read from a server. */
function readFrom(id: string, entry: ConversationMeta | undefined): ServerData | undefined {
  if (entry) return entry.shownFrom;
  return useChatStore.getState().conversations[id]?.shownFrom;
}

const messagesOf = async (id: string, entry: ConversationMeta | undefined): Promise<readonly Message[]> =>
  (entry ? loadMessages(id, { strictRead: true }) : useChatStore.getState().conversations[id]?.messages ?? []);

/** The unfinished goal a computer of the person set in a conversation of this computer. */
function goalOf(id: string, entry: ConversationMeta | undefined): GoalState | undefined {
  if (!entry) return undefined;
  const from = entry.shownFrom;
  const told = from && !isServerStarted(from, id) ? useCloudTaskStore.getState().goals[serverConversationId(id, from.serverId)]?.state : undefined;
  const goal = told ?? entry.goal;
  return goal?.phase === 'complete' ? undefined : goal;
}

/** The messages that waited on the server for the conversation as it was read, and that it has no longer. */
async function lostInputs(id: string, from: ServerData, shown: readonly string[], held: Held): Promise<CopyDraft[]> {
  const conversationId = serverConversationId(id, from.serverId);
  const copy = useCloudTaskStore.getState().copies[conversationId];
  if (!copy || !sameLine(copy.line, from)) return [];
  const offers = await invokeCloud<LocalOffer[]>('operations.offers');
  const known = new Set([...shown, ...held.messages, ...held.inputs, ...offers.map(({ task }) => task.record?.messageId)]);
  const waiting = new Set(copy.positions.filter(({ state }) => state !== 'ended' && state !== 'handed').map(({ messageId }) => messageId));
  const lost = copy.records.filter(({ messageId, hidden, body }) => waiting.has(messageId) && !hidden && body && !known.has(messageId));
  return Promise.all(lost.map(async (record: InputRecord): Promise<CopyDraft> => {
    const { content, timestamp, imageEdit } = record.body!;
    const item: QueuedInput = {
      id: record.messageId, text: content, timestamp, ...(imageEdit && { imageEditRequest: imageEdit as unknown as QueuedInput['imageEditRequest'] }),
    };
    return {
      opId: crypto.randomUUID(), messageId: record.messageId, origin: { line: from, conversationId },
      task: {
        ...await taskOfQueued(id, item), record: { ...record, fact: 'mayHaveRun', ranIn: record.ranIn ?? conversationId },
        ...(record.attachments.length && { missing: record.attachments.map(({ name }) => name) }),
      },
    };
  }));
}

/** The files the copy begins with: every path names the copy, and a message whose result never came says why. */
async function filesOfCopy(id: string, entry: ConversationMeta | undefined, present: PresentLine, folders: Folders): Promise<Files> {
  const from = readFrom(id, entry);
  const files: Files = entry ? await readConversationFiles(entry) : {
    'messages.jsonl': useChatStore.getState().conversations[id]?.messages.map(message => `${JSON.stringify(message)}\n`).join('') ?? '',
    'stream-snapshot.json': null, 'checkpoint.json': null,
  };
  const paths = createConversationPaths(await appDataDir());
  // The records of a conversation in the cloud name it by the server's id.
  const conversationId = from ? serverConversationId(id, from.serverId) : id;
  const results = new Set<string>();
  for (const name of savedResultNames(files, conversationId)) {
    if (await fs.exists(await join(paths.resultsDir(id), name))) results.add(name);
  }
  const placed = placeResults(files, { conversationId, directory: `${folders.to}/results`, held: results });

  const messages = projectLedger({
    ledgerText: placed['messages.jsonl'], snapshotText: placed['stream-snapshot.json'] && JSON.stringify(placed['stream-snapshot.json']),
  }).messages;
  const answered = collectAnsweredLoopIds(messages);
  const unknown = new Set(from ? messages.filter(({ role, runState, loopId }) => role === 'user' && UNFINISHED_RUN_STATES.has(runState)
    && !(loopId && answered.has(loopId))).map(message => message.id) : []);
  const restored = present?.serverId === from?.serverId && present?.deviceId === from?.deviceId;
  const mayHold = new RegExp([id, ...unknown].map(text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
  return changeMessages(placed, mayHold, (message) => {
    Object.assign(message, movedPaths(message, folders));
    if (unknown.has(message.id!) && UNFINISHED_RUN_STATES.has(message.runState)) {
      message.runState = 'interrupted';
      message.runInterruptCause = restored ? 'backupRestored' : 'connectionLost';
    }
    return true;
  });
}

async function writeCopy(
  id: string, copyId: string, entry: ConversationMeta | undefined, title: string, present: PresentLine, folders: Folders,
): Promise<void> {
  const shown = useChatStore.getState().conversations[id];
  await installFiles(copyId, await filesOfCopy(id, entry, present, folders));
  const messages = await loadMessages(copyId, { strictRead: true });
  const now = Date.now();
  // The copy is a plain conversation of this computer: the original keeps its schedule, trigger and IM channel.
  const {
    imChannelId: _im, imPlatform: _platform, scheduledTaskId: _schedule, triggerId: _trigger,
    shownFrom: _from, savedAs: _saved, localOnly: _local, goal: _goal, ...kept
  } = entry ?? { createdAt: shown?.createdAt ?? now, updatedAt: now, teamId: shown?.teamId } as ConversationMeta;
  const goal = goalOf(id, entry);
  const paused = goal?.phase === 'active' ? pauseGoal(goal, goalRef(goal), now) : undefined;
  if (paused && !paused.ok) throw new Error('The goal of the copy could not be paused');
  const copy: ConversationMeta = {
    ...kept, id: copyId, title: entry?.savedCopy ? title : format(getI18n().cloudRun.localCopyTitle, { title }),
    readOnly: false, savedCopy: true, messageCount: messages.length,
    ...(goal && { goal: { ...paused?.goal ?? goal, id: crypto.randomUUID() } }),
  };
  await updateIndexEntry(copy);
  if (entry) await updateIndexEntry({ ...entry, savedAs: copyId });
  await flushIndex();
  useChatStore.setState(s => {
    s.conversationIndex[copyId] = copy;
    s.conversations[copyId] = { ...copy, messages, status: 'idle' };
    for (const original of [s.conversationIndex[id], s.conversations[id]]) if (original && entry) original.savedAs = copyId;
  });
}

async function save(id: string, { present, all, held, queue }: CopyRequest): Promise<void> {
  await flushStreamSnapshots();
  await flushWrites();
  const { entries } = await loadIndex();
  const entry = entries[id];
  const from = readFrom(id, entry);
  const shown = idsOf(await messagesOf(id, entry));

  const line = all ? undefined : present;
  await saveEdits();
  const offers = (await invokeCloud<LocalOffer[]>('operations.offers')).filter(offer => offer.task.conversationId === id && goesWithCopy(offer, line));
  const drafts: CopyDraft[] = [];
  for (const item of queue ?? []) drafts.push({ opId: crypto.randomUUID(), messageId: item.id, task: await taskOfQueued(id, item) });
  if (from && (all || held)) drafts.push(...await lostInputs(id, from, shown, held ?? NOTHING));
  const field = all || queue || (from && !isOnLine(present, from)) ? await taskOfField(id) : undefined;
  if (field) drafts.push({ opId: crypto.randomUUID(), messageId: crypto.randomUUID(), task: field });

  const earlier = entry?.savedAs !== undefined && entries[entry.savedAs] ? entry.savedAs : undefined;
  const saved = earlier !== undefined && hasAll(idsOf(await loadMessages(earlier, { strictRead: true })), shown) ? earlier : undefined;
  const open = (await invokeCloud<OpenCopy[]>('operations.copies')).some(({ conversationId }) => conversationId === id);
  const adds = offers.length > 0 || drafts.length > 0;
  if (!open && !adds && (saved !== undefined || (shown.length === 0 && !goalOf(id, entry)))) return;

  const copyId = await invokeCloud<string>('operations.openCopy', { conversationId: id, copyId: saved ?? crypto.randomUUID() });
  const written = entries[copyId] !== undefined;
  const folders = await invokeCloud<Folders>('file.copyConversation', { from: id, to: copyId, keep: written });
  if (!written) {
    const listed = useCloudTaskStore.getState().conversations[id]?.title;
    const words = [...offers, ...drafts][0]?.task.text;
    const title = entry?.title || listed || useChatStore.getState().conversations[id]?.title || words || getI18n().sidebar.newTask;
    await writeCopy(id, copyId, entry, title, present, folders);
  }
  if (offers.some(({ opId }) => opId === editedOffer(id))) {
    // The message in the field goes with the copy, as the field has it now.
    emptyField(id);
    await saveEdits();
  }
  await invokeCloud('operations.closeCopy', { conversationId: id, copyId, ...(line !== undefined && { line }), drafts, folders });
  if (field) emptyField(id);
  operationsChanged();
  // What the person looks at stays in view.
  const { activeConversationId, switchConversation } = useChatStore.getState();
  if (all && activeConversationId === id) switchConversation(copyId);
}

let last: Promise<unknown> = Promise.resolve();

/**
 * Saves the conversation `id` of this computer, or one only the server had, as a copy. A copy made
 * of it before that has all of its messages only gets the messages that wait. Copies are made one
 * after the other.
 */
export function saveCopy(id: string, request: CopyRequest): Promise<void> {
  const work = () => save(id, request);
  const done = last.then(work, work);
  last = done;
  return done;
}

/** Whether the read-only conversation shows other server data than `present`. */
export function isLeftBehind(id: string, entry: ConversationMeta | undefined, present: PresentLine): boolean {
  const from = readFrom(id, entry);
  return from !== undefined && !(entry && writtenHere(entry)) && !isOnLine(present, from);
}

/**
 * The server's conversation, as `line` has it, is about to take the place of what `id` shows: what
 * other server data had and it lacks is saved first.
 */
export async function saveBeforeReplacing(id: string, line: DataLine, held: Held): Promise<void> {
  const entry = (await loadIndex()).entries[id];
  if (!isLeftBehind(id, entry, line)) return;
  const shown = idsOf(await messagesOf(id, entry));
  const lost = await lostInputs(id, readFrom(id, entry)!, shown, held);
  if (hasAll(held.messages, shown) && lost.length === 0) return;
  await saveCopy(id, { present: line, held });
}

/**
 * This computer has the server data `present` now, or none. Each read-only conversation of other
 * data with something that waits for the person is saved at once; the rest stays in place until
 * something takes its place. Goes on with the copies that were not finished.
 */
export async function saveLeftConversations(present: PresentLine): Promise<void> {
  const { entries } = await loadIndex();
  const offers = await invokeCloud<LocalOffer[]>('operations.offers');
  const open = await invokeCloud<OpenCopy[]>('operations.copies');
  const left = offers.filter(offer => offer.origin && goesWithCopy(offer, present)).map(({ task }) => task.conversationId)
    .filter(id => !entries[id] || !writtenHere(entries[id]));
  const shown = Object.values(entries).filter(entry => isLeftBehind(entry.id, entry, present)
    && (!composerIsEmpty(entry.id) || (entry.savedAs === undefined && goalOf(entry.id, entry)))).map(({ id }) => id);
  const inView = Object.keys(useChatStore.getState().conversations)
    .filter(id => !entries[id] && isLeftBehind(id, undefined, present) && !composerIsEmpty(id));
  for (const id of new Set([...open.map(({ conversationId }) => conversationId), ...left, ...shown, ...inView])) await saveCopy(id, { present });
}
