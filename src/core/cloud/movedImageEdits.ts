/**
 * The image edits a conversation brings along when it moves to this computer and that no service
 * has been sent. Their pictures are fetched before the move completes, and the messages name them
 * by their places here, so this computer can carry the edits out.
 */
import type { InputAttachment } from '@abu/protocol';
import { changeMessages } from '@/core/session/movedResults';
import { placeImageEdit } from '@/types/media';
import { invokeCloud } from './bridge';

/** By message, where its pictures are on this computer, by their names. */
export type MovedPictures = ReadonlyMap<string, Readonly<Record<string, string>>>;

/** The pictures of the edits that are in the folder of the conversation `localConversationId`. */
export async function picturesHere(
  serverId: string, localConversationId: string, edits: readonly { messageId: string; attachments: readonly InputAttachment[] }[],
): Promise<MovedPictures> {
  const pictures = new Map<string, Record<string, string>>();
  for (const { messageId, attachments } of edits) {
    const files: Record<string, string> = {};
    for (const { name, sha256 } of attachments) {
      const path = await invokeCloud<string | null>('file.keep', { serverId, localConversationId, name, sha256 });
      if (path !== null) files[name] = path;
    }
    pictures.set(messageId, files);
  }
  return pictures;
}

/** The records with the pictures of their image edits at their places here. */
export function placeImageEdits<Records extends Parameters<typeof changeMessages>[0]>(records: Records, pictures: MovedPictures): Records {
  if (pictures.size === 0) return records;
  return changeMessages(records, /"imageEditRequest"/, (message) => {
    const files = message.imageEditRequest && pictures.get(message.id!);
    if (!files) return false;
    message.imageEditRequest = placeImageEdit(message.imageEditRequest!, files);
    return true;
  });
}
