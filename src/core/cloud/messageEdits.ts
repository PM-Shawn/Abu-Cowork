/**
 * 「编辑后发送」: a message that waits on this computer goes into the message field of its
 * conversation. The main process keeps it, with its files and what is known about it, while the
 * person edits it, after a restart as well. What the field held before waits in the conversation as
 * a message of its own.
 */
import { readFile } from '@tauri-apps/plugin-fs';
import { rebuildImageAttachments } from '@/components/chat/imageAttachmentRebuild';
import { buildUserMessageContent } from '@/core/agent/agentLoop';
import type { QueuedInput } from '@/core/agent/userInputQueue';
import { parseGoalCommand } from '@/core/goal/goalCommand';
import { normalizeObjective } from '@/core/goal/goalTransitions';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import {
  COMPOSER_DRAFT_SAVE_DELAY_MS, editedDraftKeys, getComposerDraftKey, getComposerDraftScopeForEnterpriseMode, readComposerDraft,
  subscribeComposerDraftWrites, useComposerDraftStore, writeComposerDraft, type ComposerDraft,
} from '@/stores/composerDraftStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { useImageEditStore } from '@/stores/imageEditStore';
import type { ImageAttachment, Message } from '@/types';
import { uint8ArrayToBase64 } from '@/utils/base64';
import { draftMessage, holdsMessage } from '@/utils/composerMessage';
import { extractFileReferences } from '@/utils/fileReference';
import { getBaseName } from '@/utils/pathUtils';
import { invokeCloud } from './bridge';
import { cloudConnection } from './connection';
import { cloudConversationOf } from './conversationPlace';
import { lineOf } from './dataLine';
import { useHandoffStore } from './handoffStore';
import { savedImagePaths } from './messageFiles';
import { refreshOperations } from './operationRounds';
import type { LocalOffer, LocalTask } from './operations';
import { returnQueuedInput, showHeldInputs } from './opRunner';

type EditedTask = Omit<LocalTask, 'record'>;
type Draft = Omit<ComposerDraft, 'editing'>;

const composerKey = (localId: string) =>
  getComposerDraftKey(localId, getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode));

export const composerIsEmpty = (localId: string): boolean => !holdsMessage(readComposerDraft(composerKey(localId)));

/** The messages a message field of this window holds or has held. */
const known = new Set<string>();
/** The messages that are being sent from the message field. */
const leaving = new Set<string>();
/** The files that images of the message field were saved to, by the id of the image. */
const imageFiles = new Map<string, string>();
/** The texts that were saved when the application started. */
let atStart: Readonly<Record<string, { text: string }>> = {};

/** One change of the kept messages after the other. */
let work: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const done = work.then(change, change);
  work = done;
  return done;
}

/** The message field shows this message, so its conversation does not. */
export const inMessageField = ({ opId, task }: LocalOffer): boolean =>
  leaving.has(opId) || readComposerDraft(composerKey(task.conversationId)).editing?.opId === opId;

/** What the message field holds, as a message. Its images are saved once, and the picture data stays in their files. */
async function taskOf(localId: string, draft: Draft, timestamp: number): Promise<EditedTask> {
  const message = draftMessage(draft);
  const filePaths = draft.files.flatMap(({ path }) => (path ? [path] : []));
  const command = draft.images.length || filePaths.length ? null : parseGoalCommand(message);
  const goalObjective = command?.kind === 'create' ? normalizeObjective(command.objective) : '';
  const text = goalObjective || message;
  const images = draft.images.map(image => ({ ...image, filePath: image.filePath ?? imageFiles.get(image.id) }));
  const content = await buildUserMessageContent(localId, text, images);
  const imagePaths = savedImagePaths(content);
  images.forEach(({ id }, index) => imageFiles.set(id, imagePaths[index]));
  return {
    conversationId: localId, timestamp, text, imagePaths, filePaths, folderPath: null, ...(goalObjective && { goalObjective }),
    content: (typeof content === 'string' ? content : content.map(block => (
      block.type === 'image' ? { ...block, source: { ...block.source, data: '' } } : block
    ))) as unknown as LocalTask['content'],
  };
}

const withPicture = async (image: ImageAttachment): Promise<ImageAttachment> =>
  (image.data || !image.filePath ? image : { ...image, data: uint8ArrayToBase64(await readFile(image.filePath)) });

const fileOf = (path: string) => ({ id: crypto.randomUUID(), path, name: getBaseName(path) });

/** The message as the message field holds it. */
async function draftOf({ opId, task }: LocalOffer): Promise<Draft> {
  return {
    text: task.goalObjective === undefined ? task.text : `/goal ${task.goalObjective}`,
    images: await Promise.all((rebuildImageAttachments(task.content as unknown as Message['content'], `edit-${opId}`) ?? []).map(withPicture)),
    files: task.filePaths.map(fileOf), references: [], selectedSkill: null, selectedAgent: null,
  };
}

/** The conversation of the paired server the conversation `localId` shows. */
const cloudIdOf = (localId: string): string | undefined => cloudConversationOf(localId, {
  snapshot: cloudConnection.getSnapshot(), handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState(),
}) ?? (useChatStore.getState().conversationIndex[localId] ? undefined : localId);

/** A message the person has not sent, of the conversation as it is now. */
async function asideOf(localId: string, draft: Draft): Promise<LocalOffer & { aside: true }> {
  const line = lineOf(cloudConnection.getSnapshot());
  const conversationId = cloudIdOf(localId);
  return {
    opId: crypto.randomUUID(), messageId: crypto.randomUUID(), aside: true, task: await taskOf(localId, draft, Date.now()),
    ...(line && conversationId && { origin: { line, conversationId } }),
  };
}

/** Whether the message belongs to the conversation of its id that this computer shows now. */
function fits({ origin, task }: LocalOffer): boolean {
  const conversationId = cloudIdOf(task.conversationId);
  if (!origin || conversationId === undefined) return true;
  const { server } = cloudConnection.getSnapshot();
  // Until the first connection after a start, the paired server is known and its `dataEpoch` is not.
  const dataEpoch = lineOf(cloudConnection.getSnapshot())?.dataEpoch;
  return origin.conversationId === conversationId && origin.line.serverId === server?.serverId && origin.line.deviceId === server.deviceId
    && (dataEpoch === undefined || origin.line.dataEpoch === dataEpoch);
}

/** The field goes on as it is, and what it holds is no longer the message `opId`. */
function unlink(key: string, opId: string): void {
  const draft = readComposerDraft(key);
  if (draft.editing?.opId === opId) writeComposerDraft(key, { ...draft, editing: undefined });
}

/** Keeps the edited message as the field holds it. One the person emptied is dropped. */
async function save(key: string, draft: ComposerDraft): Promise<void> {
  const { opId, task } = draft.editing!;
  if (!holdsMessage(draft)) await invokeCloud('operations.closeOffer', { opId });
  else if (await invokeCloud<boolean>('operations.saveOffer', { opId, task: await taskOf(task.conversationId, draft, task.timestamp) })) return;
  unlink(key, opId);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function saveNow(key: string): Promise<void> {
  clearTimeout(timers.get(key));
  timers.delete(key);
  return inTurn(async () => {
    const draft = readComposerDraft(key);
    if (draft.editing && !leaving.has(draft.editing.opId)) await save(key, draft);
  });
}

function saveSoon(key: string): void {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => { void saveNow(key); }, COMPOSER_DRAFT_SAVE_DELAY_MS));
}

/** Saves every edited message at once, after the changes that are under way. */
export async function saveEdits(): Promise<void> {
  await Promise.all(editedDraftKeys().map(saveNow));
  await inTurn(async () => {});
}

/** Saves the edited messages while the person types. Whatever takes the place of one in the field leaves it in its conversation. */
export function watchEdits(): () => void {
  atStart = useComposerDraftStore.getState().drafts;
  const stop = subscribeComposerDraftWrites((key, draft, previous) => {
    if (previous?.editing && previous.editing.opId !== draft.editing?.opId && holdsMessage(previous)) {
      const { opId, task } = previous.editing;
      void inTurn(async () => invokeCloud('operations.saveOffer', { opId, task: await taskOf(task.conversationId, previous, task.timestamp) }))
        .then(refreshOperations);
    }
    if (!draft.editing) return;
    saveSoon(key);
    // Its conversation shows it no longer.
    if (previous?.editing?.opId !== draft.editing.opId) void refreshOperations();
  });
  return () => {
    stop();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    known.clear();
  };
}

/** What the field holds besides the message it edits. The words of an image edit belong to that edit. */
function ownDraft(key: string): ComposerDraft {
  const draft = readComposerDraft(key);
  return useImageEditStore.getState().active[key] ? { ...draft, text: '' } : draft;
}

/** An image edit keeps its words, and the field is free for the message. */
function leaveImageEdit(key: string): void {
  const { active, setPrompt } = useImageEditStore.getState();
  if (!active[key]) return;
  setPrompt(active[key], readComposerDraft(key).text);
  useImageEditStore.setState({ active: Object.fromEntries(Object.entries(active).filter(([composer]) => composer !== key)) });
}

/** Puts the message `opId` into the message field of `localId`. False when it was decided about already. */
export async function editOffer(localId: string, opId: string): Promise<boolean> {
  const key = composerKey(localId);
  await saveNow(key);
  const taken = await inTurn(async () => {
    const before = ownDraft(key);
    if (before.editing?.opId === opId) return true;
    const draft = !before.editing && holdsMessage(before) ? await asideOf(localId, before) : undefined;
    const offer = await invokeCloud<LocalOffer | null>('operations.editOffer', { opId, messageId: crypto.randomUUID(), ...(draft && { draft }) });
    if (!offer) return false;
    const content = await draftOf(offer);
    const now = ownDraft(key);
    known.add(opId);
    leaveImageEdit(key);
    writeComposerDraft(key, { ...content, editing: offer });
    // A message that was edited until now is saved by the write itself (`watchEdits`).
    if (now.editing) return true;
    // What the person typed meanwhile is kept with the rest.
    if (draft) {
      if (holdsMessage(now)) await invokeCloud('operations.saveOffer', { opId: draft.opId, task: await taskOf(localId, now, draft.task.timestamp) });
      else await invokeCloud('operations.closeOffer', { opId: draft.opId });
    } else if (holdsMessage(now)) await invokeCloud('operations.keepOffer', { offer: await asideOf(localId, now) });
    return true;
  });
  await refreshOperations();
  return taken;
}

/** A message of the queue on this computer. It names its files in its text, each on a line of its own. */
function draftOfWords(message: string): Draft {
  const references = new Set(extractFileReferences(message));
  return {
    text: message.split('\n').filter(line => !references.has(line)).join('\n').trim(),
    files: [...references].map(reference => fileOf(reference.slice('[Attachment: `'.length, -'`]'.length))),
    images: [], references: [], selectedSkill: null, selectedAgent: null,
  };
}

/** A message of the queue as the conversation keeps one that waits for the person. */
export async function taskOfQueued(localId: string, { text, images, timestamp, imageEditRequest }: QueuedInput): Promise<EditedTask> {
  const task = await taskOf(localId, { ...draftOfWords(text), images: images ?? [] }, timestamp);
  if (!imageEditRequest) return task;
  return {
    ...task, imageEdit: imageEditRequest as unknown as EditedTask['imageEdit'],
    filePaths: [...task.filePaths, ...imageEditRequest.attachmentRefs.map(({ fileRef }) => fileRef.originalPath)],
  };
}

/** What the message field of `localId` holds that is no message yet, as one that waits for the person. */
export async function taskOfField(localId: string): Promise<EditedTask | undefined> {
  const draft = ownDraft(composerKey(localId));
  return draft.editing || !holdsMessage(draft) ? undefined : taskOf(localId, draft, Date.now());
}

/** The message in the field of `localId`, by its record. */
export const editedOffer = (localId: string): string | undefined => readComposerDraft(composerKey(localId)).editing?.opId;

/** What the field held waits in another conversation. */
export function emptyField(localId: string): void {
  writeComposerDraft(composerKey(localId), { text: '', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null });
}

/** 「放回输入框」 of a message from the cloud that waits on this computer: it stays the message it was. */
export async function putInputBack(localId: string, item: QueuedInput): Promise<void> {
  const opId = crypto.randomUUID();
  const task = await taskOfQueued(localId, item);
  if (!await returnQueuedInput(localId, item, { opId, task })) return;
  if (composerIsEmpty(localId)) await editOffer(localId, opId);
  else await refreshOperations();
}

/**
 * 「放回输入框」 of a message that waits for the running task. `take` takes it out of the queue, and
 * says whether the task had not read it yet.
 */
export async function putWordsBack(localId: string, message: string, take: () => boolean): Promise<void> {
  const draft = draftOfWords(message);
  if (composerIsEmpty(localId)) {
    if (take()) writeComposerDraft(composerKey(localId), draft);
    return;
  }
  await inTurn(async () => {
    const offer = await asideOf(localId, draft);
    await invokeCloud('operations.keepOffer', { offer });
    if (!take()) await invokeCloud('operations.closeOffer', { opId: offer.opId });
  });
  await refreshOperations();
}

/** 「复制到输入框」 of a message in the conversation, with its words `text`. In a field that holds something it waits as a message of its own. */
export async function copyToField(localId: string, text: string, content: Message['content']): Promise<void> {
  const images = await Promise.all((rebuildImageAttachments(content, `copy-${crypto.randomUUID()}`) ?? []).map(withPicture));
  const draft = { ...draftOfWords(text), images };
  if (composerIsEmpty(localId)) {
    writeComposerDraft(composerKey(localId), draft);
    return;
  }
  await inTurn(async () => invokeCloud('operations.keepOffer', { offer: await asideOf(localId, draft) }));
  await refreshOperations();
}

/**
 * Sends the edited message from the field. `send` says with `accepted` that the message has gone,
 * and answers `false` when it stays; the message waits no longer in the first case only.
 */
export async function sendEdited(
  { opId, task }: LocalOffer, send: (accepted: () => void) => Promise<boolean | void>,
): Promise<boolean | void> {
  const key = composerKey(task.conversationId);
  let gone: Promise<void> | undefined;
  const accepted = () => {
    gone ??= inTurn(async () => {
      // A message that went to the server took its row along; the row of any other goes with a run here.
      await invokeCloud('operations.closeOffer', { opId, startedIn: task.conversationId });
      unlink(key, opId);
    }).then(showHeldInputs);
  };
  leaving.add(opId);
  try {
    const result = await send(accepted);
    if (result !== false) accepted();
    await gone;
    return result;
  } finally {
    leaving.delete(opId);
    if (!gone) {
      saveSoon(key);
      // The caller puts the message back into the field before the read has its answer.
      void refreshOperations();
    }
  }
}

/** Brings the message fields in line with what the main process kept: after a start, and when the server is another one. */
export async function readEdits(offered: readonly LocalOffer[]): Promise<void> {
  for (const offer of offered) {
    const { opId, task } = offer;
    const key = composerKey(task.conversationId);
    if (readComposerDraft(key).editing?.opId === opId) {
      if (fits(offer)) continue;
      known.delete(opId);
      writeComposerDraft(key, { text: '', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null });
    } else if (offer.editing && !known.has(opId) && !leaving.has(opId) && fits(offer)) {
      known.add(opId);
      await inTurn(() => restore(key, opId));
    }
  }
}

async function restore(key: string, opId: string): Promise<void> {
  const offer = (await invokeCloud<LocalOffer[]>('operations.offers')).find(item => item.opId === opId);
  if (!offer) return;
  const content = await draftOf(offer);
  const now = readComposerDraft(key);
  const onlyText = !now.editing && !now.images.length && !now.files.length && !now.references.length;
  // The saved text of the field is this message as it was a moment earlier. Anything else the person has written since.
  if (onlyText && ['', content.text, atStart[key]?.text].includes(now.text)) writeComposerDraft(key, { ...content, editing: offer });
}
