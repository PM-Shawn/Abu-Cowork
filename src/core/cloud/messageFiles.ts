/** A message the server holds, as this computer needs it to put it back into the message field or to send it again. */
import type { InputRecord } from '@abu/protocol';
import { getI18n } from '@/i18n';
import type { MessageContent } from '@/types';
import { base64ToUint8Array, uint8ArrayToBase64 } from '@/utils/base64';
import { IMAGE_MAGIC_PREFIX_BYTES, sniffImageMediaType, SUPPORTED_IMAGE_TYPES } from '@/utils/imageUtils';
import { wordsOfMessage } from './attachments';
import { invokeCloud } from './bridge';
import { cloudConnection } from './connection';
import type { DataLine } from './dataLine';
import type { LocalTask } from './operations';

type ImageBlock = Extract<MessageContent, { type: 'image' }>;
type MessageWithFiles = Pick<InputRecord, 'conversationId' | 'messageId' | 'attachments'>;

/** The files the images of a message were saved to. An image that could not be saved is not sent without its picture. */
export function savedImagePaths(content: string | MessageContent[]): string[] {
  return typeof content === 'string' ? [] : content.flatMap((block) => {
    if (block.type !== 'image') return [];
    if (!block.filePath) throw new Error(getI18n().chat.messageSaveFailed);
    return [block.filePath];
  });
}

/**
 * Copies the files of the message into the conversation `localId` of this computer, and returns the
 * path and the parts of each by its name. `handoffId`: the move that brought the message here.
 */
async function copyFiles(line: DataLine, record: MessageWithFiles, localId: string, handoffId = '') {
  const { conversationId, messageId, attachments } = record;
  const copies = new Map<string, { path: string; parts: string[] }>();
  const parts = new Map<string, string[]>();
  if (attachments.length === 0) return copies;
  for (let offset: number | null = 0; offset !== null;) {
    const answer: { files: { name: string; offset: number; data: string }[]; nextOffset: number | null } =
      await cloudConnection.on(line).call('inputs.attachments.get', { conversationId, handoffId, messageId, offset });
    for (const { name, offset: from, data } of answer.files) {
      const file = attachments.find(attachment => attachment.name === name);
      if (!file) throw new Error('The server sent a file the message does not name');
      const own = [...(parts.get(name) ?? []), data];
      parts.set(name, own);
      const path = await invokeCloud<string | null>('file.keepPart', {
        serverId: line.serverId, localConversationId: localId, name, sha256: file.sha256, size: file.size, offset: from, data,
      });
      if (path !== null) copies.set(name, { path, parts: own });
    }
    offset = answer.nextOffset;
  }
  if (copies.size !== attachments.length) throw new Error('The server left out a file of the message');
  return copies;
}

/** Where the files of a message are on this computer, by their names, once they are fetched. */
export async function keepMessageFiles(line: DataLine, record: MessageWithFiles, localId: string, handoffId?: string): Promise<Record<string, string>> {
  const copies = await copyFiles(line, record, localId, handoffId);
  return Object.fromEntries([...copies].map(([name, { path }]) => [name, path]));
}

function imageOf(path: string, parts: readonly string[]): ImageBlock | undefined {
  const head = base64ToUint8Array(parts[0]).subarray(0, IMAGE_MAGIC_PREFIX_BYTES);
  const mediaType = sniffImageMediaType(head);
  if (mediaType === null || !SUPPORTED_IMAGE_TYPES.includes(mediaType)) return undefined;
  // Parts of one file can end inside a base64 group, so they are joined as bytes.
  const data = parts.length === 1 ? parts[0] : joined(parts);
  return { type: 'image', source: { type: 'base64', media_type: mediaType as ImageBlock['source']['media_type'], data }, filePath: path };
}

function joined(parts: readonly string[]): string {
  const bytes = parts.map(base64ToUint8Array);
  const all = new Uint8Array(bytes.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of bytes) {
    all.set(part, at);
    at += part.length;
  }
  return uint8ArrayToBase64(all);
}

/** A file of a message, copied into a conversation of this computer; `image` when the message shows it as one. */
export interface FetchedFile { name: string; path: string; image?: ImageBlock }

/** The files of the message in the order its record names them. */
export async function fetchMessageFiles(line: DataLine, record: MessageWithFiles, localId: string): Promise<FetchedFile[]> {
  const copies = await copyFiles(line, record, localId);
  return record.attachments.map(({ name }) => {
    const { path, parts } = copies.get(name)!;
    const image = imageOf(path, parts);
    return { name, path, ...(image && { image }) };
  });
}

/** Reads the message with its files. Nothing is asked of the server's queue. */
export async function localTaskOf(line: DataLine, record: InputRecord, localId: string): Promise<LocalTask> {
  const { body, attachments, goalId } = record;
  if (!body) throw new Error('The message has no words any more');
  const text = wordsOfMessage(body.content, attachments.map(({ name }) => name));
  const files = await fetchMessageFiles(line, record, localId);
  const images = files.flatMap(({ image }) => image ?? []);
  const imagePaths = images.map(({ filePath }) => filePath!);
  return {
    conversationId: localId, timestamp: body.timestamp, text, imagePaths,
    content: (images.length ? [...images, ...(text ? [{ type: 'text', text }] : [])] : text) as unknown as LocalTask['content'],
    filePaths: files.map(({ path }) => path).filter(path => !imagePaths.includes(path)), folderPath: null,
    ...(goalId !== undefined && { goalObjective: text }), record,
  };
}
