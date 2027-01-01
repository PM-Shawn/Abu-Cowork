/**
 * Runs a cloud conversation again from an earlier message of the person: 「编辑」 and 「重新生成」. The
 * request is a record of the main process like that of any later message, and until the server has
 * taken it the conversation stays as it is.
 */
import { RpcErrorCode, type InputRecord, type RerunPlan } from '@abu/protocol';
import { buildUserMessageContent } from '@/core/agent/agentLoop';
import { exists } from '@/core/tools/fsBridge';
import { getI18n } from '@/i18n';
import { useCloudTaskStore, type CloudCopy } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { ImageAttachment, MessageContent } from '@/types';
import { extractFileReferences } from '@/utils/fileReference';
import { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE, distinctNames, messageWithAttachments, planCloudAttachments } from './attachments';
import { invokeCloud, isConnectionLoss } from './bridge';
import { CloudRpcError } from './client';
import { cloudConnection } from './connection';
import type { DataLine } from './dataLine';
import { fetchMessageFiles, savedImagePaths } from './messageFiles';
import { refreshConversation, waitForRerun, type RerunEnd } from './messageHandlers';
import { showHeldInputs } from './opRunner';
import type { LocalTask, NewOperation, Operation, OwnFiles } from './operations';

export interface RunAgain {
  /** The conversation of this computer that shows it, and its id on the server. */
  localId: string;
  cloudId: string;
  /** The server data the person saw the conversation of. */
  line: DataLine;
  fromMessageId: string;
  /** The words with the lines that name the files, as the editor has them. */
  words: string;
  /** Puts the expert or the skill the message was for in front of its words. */
  route: (words: string) => string;
  /** The pictures the message has in the conversation itself. */
  images?: ImageAttachment[];
  again: 'edit' | 'same';
  version: RerunPlan['version'];
  /** The files of the task that go back to what they held. */
  restore?: string[];
  /** What this computer has of the turns that leave, and which files of its folder go back with those of the server. */
  ownFiles: OwnFiles;
}

type InputAttachment = InputRecord['attachments'][number];
/** A file the server has of an earlier message. */
interface ServerFile { path: string; file: InputAttachment; record: InputRecord }

const pathIn = (reference: string): string => reference.slice('[Attachment: `'.length, -'`]'.length);

/** The file a line of a message names, when a message of the conversation has it on the server. */
function serverFile(path: string, fromMessageId: string, records: readonly InputRecord[]): ServerFile | undefined {
  const root = `${CLOUD_WORKSPACE}/${CLOUD_ATTACHMENT_DIR}/`;
  if (!path.startsWith(root)) return undefined;
  const place = path.slice(root.length).split('/');
  const name = place.pop()!;
  // The files of the first message of a task lie in the folder itself.
  const owners = place.length === 1 ? records.filter(({ messageId }) => messageId === place[0])
    : place.length === 0 ? [...records].sort((a, b) => Number(b.messageId === fromMessageId) - Number(a.messageId === fromMessageId)) : [];
  for (const record of owners) {
    const file = record.attachments.find(attachment => attachment.name === name);
    if (file) return { path: `${CLOUD_ATTACHMENT_DIR}/${[...place, name].join('/')}`, file, record };
  }
  return undefined;
}

/** The words of the message, and the files its lines name on the server and on this computer. Any other line stays a line. */
async function partsOf({ words, fromMessageId }: RunAgain, records: readonly InputRecord[]) {
  const server: ServerFile[] = [];
  const here: string[] = [];
  const named = new Set<string>();
  const known = records.some(({ messageId }) => messageId === fromMessageId);
  for (const reference of new Set(extractFileReferences(words))) {
    const path = pathIn(reference);
    const file = serverFile(path, fromMessageId, records);
    if (file) server.push(file);
    // The message ran on this computer before the conversation went to the cloud.
    else if (!known && !path.startsWith(`${CLOUD_WORKSPACE}/`) && await exists(path)) here.push(path);
    else continue;
    named.add(reference);
  }
  const text = named.size === 0 ? words : words.split('\n').filter(line => !named.has(line)).join('\n').replace(/\n{3,}/gu, '\n\n');
  return { text: text.trim(), server, here };
}

/** The files as this computer has them after it fetched them. */
async function fetched(files: readonly ServerFile[], line: DataLine, localId: string) {
  const byMessage = new Map<InputRecord, Awaited<ReturnType<typeof fetchMessageFiles>>>();
  for (const { record } of files) if (!byMessage.has(record)) byMessage.set(record, await fetchMessageFiles(line, record, localId));
  return files.map(({ record, file }) => byMessage.get(record)!.find(({ name }) => name === file.name)!);
}

type Content = string | MessageContent[];
const withImages = (blocks: MessageContent[], text: string): Content => (blocks.length === 0 ? text : [...blocks, ...(text ? [{ type: 'text' as const, text }] : [])]);

/**
 * Saves the request with the message; undefined when the conversation has another one under way. The
 * message of an edit has its files on this computer, so it can wait for the person like any other
 * when the server does not take it. `end` tells what became of the request, and `later` as soon as
 * nobody can say how long that takes.
 */
export async function runAgain(request: RunAgain): Promise<{ end: Promise<RerunEnd>; leave: () => void } | undefined> {
  const { localId, cloudId, line, fromMessageId, again, version, restore, ownFiles } = request;
  const { copies } = useCloudTaskStore.getState();
  const records = copies[cloudId]?.records ?? [];
  const from = records.find(({ messageId }) => messageId === fromMessageId);
  const { text, server, here } = await partsOf(request, records);
  const own = await buildUserMessageContent(localId, '', request.images);
  const pictures = typeof own === 'string' ? [] : own.filter(block => block.type === 'image');
  const uploads = pictures.length > 0 || here.length > 0;
  // The server copies the files it has, unless some come from this computer: then all of them do.
  const files = again === 'edit' || uploads ? await fetched(server, line, localId) : [];
  const blocks = [...pictures, ...files.flatMap(({ image }) => image ?? [])];
  const imagePaths = savedImagePaths(blocks);
  const filePaths = [...here, ...files.flatMap(({ path, image }) => (image ? [] : [path]))];
  const words = request.route(text);

  const messageId = crypto.randomUUID();
  const timestamp = Date.now();
  const names = distinctNames(server.map(({ file }) => file.name));
  const copied = uploads ? [] : server.map(({ path, file }, index) => ({ path, file: { ...file, name: names[index] } }))
    .sort((a, b) => (a.file.name < b.file.name ? -1 : 1));
  const shown = again === 'edit' ? withImages(blocks, text)
    : withImages(pictures, messageWithAttachments(text, server.map(({ path }) => `${CLOUD_WORKSPACE}/${path}`)));
  const local = {
    conversationId: localId, content: shown, timestamp, text: words, imagePaths, filePaths, folderPath: null, again,
  } as unknown as LocalTask;
  const operation = {
    opId: crypto.randomUUID(), kind: 'followUp', line, method: 'tasks.rerun', local, ownFiles,
    params: {
      conversationId: cloudId, fromMessageId, version,
      record: {
        conversationId: cloudId, messageId, origin: [...from?.origin ?? [], { conversationId: cloudId, messageId: fromMessageId }],
        source: 'user', hidden: false, body: { content: words, timestamp }, fact: 'never', attachments: copied.map(({ file }) => file),
      },
      ...(copied.length > 0 && { attachments: copied.map(({ path, file }) => ({ path, name: file.name })) }),
      seenFact: from?.fact === 'mayHaveRun' ? 'mayHaveRun' : 'finished',
      ...(restore?.length && { restore: { paths: restore } }), clientRequestId: crypto.randomUUID(),
    },
  } as unknown as NewOperation;
  const { staged } = uploads ? planCloudAttachments([...filePaths, ...imagePaths], null, messageId) : { staged: [] };

  const all = await invokeCloud<Operation[]>('operations.list');
  if (all.some(({ subject }) => subject === cloudId)) return undefined;
  const { end, leave } = waitForRerun(operation.opId);
  try {
    await invokeCloud('upload.prepareTask', { serverId: line.serverId, operation, then: [], root: null, attachments: staged });
  } catch (error) {
    leave();
    throw error;
  }
  const stop = useCloudTaskStore.subscribe(({ messages }) => {
    const message = messages[localId]?.find(({ opId }) => opId === operation.opId);
    if (message?.failure || message?.busy || message?.space || message?.state === 'returning') leave();
  });
  void end.then(stop);
  await showHeldInputs();
  return { end, leave };
}

const notice = (title: string): void => { useToastStore.getState().addToast({ type: 'info', title }); };

/**
 * What running again from the message would do, for the conversation the person sees. Null when it
 * cannot run again now: a notice says why, and one that has changed is read again.
 */
export async function planAgain({ line, cloudId, fromMessageId }: Pick<RunAgain, 'line' | 'cloudId' | 'fromMessageId'>, seen: CloudCopy['version']): Promise<RerunPlan | null> {
  const t = getI18n();
  let plan: RerunPlan;
  try {
    plan = await cloudConnection.on(line).call('tasks.rerunPlan', { conversationId: cloudId, fromMessageId });
  } catch (error) {
    if (isConnectionLoss(error)) notice(t.cloud.serverOffline);
    else if (error instanceof CloudRpcError && error.code === RpcErrorCode.conversationBusy) notice(t.cloud.sendUnavailable);
    else if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) notice(t.cloud.taskLeftCloud);
    else throw error;
    return null;
  }
  if (plan.version.seq === seen.seq && plan.version.contentRevision === seen.contentRevision) return plan;
  await refreshConversation(line, cloudId);
  notice(t.cloud.rerunChanged);
  return null;
}
