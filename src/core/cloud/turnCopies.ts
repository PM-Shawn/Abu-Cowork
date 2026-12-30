/**
 * Undoing a write-back's turn, and putting it back, in the main process: it kept every file the
 * write-back overwrote, deleted or created (`electron/cloud/writeBackCopies.cjs`), checks each
 * against the disk and writes it, at any size. The window names the turn and its files only.
 */
import { invokeCloud } from './bridge';
import type { FolderSide } from './operations';

export type { FolderSide };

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

/** What a file a write-back changed holds now, and whether what it held before is kept. */
export type TurnFileNow = { kind: 'absent' | 'file' | 'symlink' | 'other'; sha256?: string; beforeKept: boolean } | { kind: 'folderGone' };

export function inspectTurnFile(conversationId: string, loopId: string, path: string) {
  return invokeCloud<TurnFileNow>('turnCopies.inspect', { conversationId, loopId, path });
}

/** One of the turns that changed a file in a row. */
export type RestoredTurn = { loopId: string; undone: boolean } & ({ writeBack: true } | { writeBack: false; start: FolderSide; end: FolderSide });

/** Gives a file what it held before the first of `turns`, one of which is a write-back. */
export function restoreTurnFile(conversationId: string, path: string, turns: RestoredTurn[]) {
  return invokeCloud<'done' | 'changed' | 'folderGone'>('turnCopies.restoreTurns', { conversationId, path, turns });
}

/** Gives a file of the folder `root` the `target`, with the content the server has for it, while it holds `now`. */
export function restoreFolderFile(request: { root: string; path: string; now: FolderSide; target: FolderSide; data?: string; executable?: boolean }) {
  return invokeCloud<'done' | 'changed' | 'folderGone'>('turnCopies.restoreFile', request);
}

/** Tells the copies of a write-back what a later restore gave its files. */
export function settleTurnCopies(conversationId: string, loopId: string, files: { path: string; now: FolderSide }[]) {
  return invokeCloud<void>('turnCopies.settle', { conversationId, loopId, files });
}

/** A restore can be skipped if the folder or file has changed since assessment. */
export function restoreTurnCopy(conversationId: string, loopId: string, direction: TurnCopyDirection, path: string, targetPath: string) {
  return invokeCloud<'done' | 'changed' | 'folderGone'>('turnCopies.restore', { conversationId, loopId, direction, path, targetPath });
}
