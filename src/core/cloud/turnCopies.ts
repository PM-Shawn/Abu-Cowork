/**
 * Undoing a write-back's turn, and putting it back, in the main process: it kept every file the
 * write-back overwrote, deleted or created (`electron/cloud/writeBackCopies.cjs`), checks each
 * against the disk and writes it, at any size. The window names the turn and its files only.
 */
import { invokeCloud } from './bridge';

export type TurnCopyDirection = 'undo' | 'reapply';

/** Where a file stands for a direction and the destination the host checked. */
export type TurnCopyAssessment =
  | { status: 'inPlace' | 'ready'; path: string; relocated: boolean }
  | { status: 'changed' | 'folderGone' };

export function assessTurnCopies(conversationId: string, loopId: string, direction: TurnCopyDirection, paths: string[]) {
  return invokeCloud<Record<string, TurnCopyAssessment>>('turnCopies.assess', { conversationId, loopId, direction, paths });
}

export function chooseTurnCopyFolder(conversationId: string, loopId: string) {
  return invokeCloud<boolean>('turnCopies.chooseFolder', { conversationId, loopId });
}

/** A restore can be skipped if the folder or file has changed since assessment. */
export function restoreTurnCopy(conversationId: string, loopId: string, direction: TurnCopyDirection, path: string, targetPath: string) {
  return invokeCloud<'done' | 'changed' | 'folderGone'>('turnCopies.restore', { conversationId, loopId, direction, path, targetPath });
}
