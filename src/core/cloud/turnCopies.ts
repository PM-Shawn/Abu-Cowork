/**
 * Undoing a write-back's turn, and putting it back, in the main process: it kept every file the
 * write-back overwrote, deleted or created (`electron/cloud/writeBackCopies.cjs`), checks each
 * against the disk and writes it, at any size. The window names the turn and its files only.
 */
import { invokeCloud } from './bridge';

export type TurnCopyDirection = 'undo' | 'reapply';

/** Where a file stands for a direction: see `writeBackCopies.cjs` `assess`. */
export type TurnCopyStatus = 'inPlace' | 'ready' | 'changed' | 'folderGone';

export function assessTurnCopies(conversationId: string, loopId: string, direction: TurnCopyDirection, paths: string[]) {
  return invokeCloud<Record<string, TurnCopyStatus>>('turnCopies.assess', { conversationId, loopId, direction, paths });
}

/** 'changed': the file no longer holds what the direction starts from, so it was left as it is. */
export function restoreTurnCopy(conversationId: string, loopId: string, direction: TurnCopyDirection, path: string) {
  return invokeCloud<'done' | 'changed'>('turnCopies.restore', { conversationId, loopId, direction, path });
}
