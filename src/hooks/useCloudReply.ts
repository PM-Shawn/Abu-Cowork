import { useCallback, useMemo } from 'react';
import { replyFiles, workspaceRelativePath, writtenBackPath, type CloudReplyFile } from '@/core/cloud/resultFiles';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudWriteBackTurn } from '@/stores/cloudTaskStore';
import { collectPresentedFiles, type PresentedFile } from '@/utils/presentedFiles';

const NO_TURNS: CloudWriteBackTurn[] = [];
const NO_FILES: CloudReplyFile[] = [];

export interface CloudReply {
  /** The write-backs this reply shows, oldest first. */
  turns: CloudWriteBackTurn[];
  /** The files the server holds for this reply, of a task without a folder of this computer. */
  files: CloudReplyFile[];
  /** How many write-backs the conversation had: files may be on disk after each. */
  writeBacks: number;
  /**
   * Where a file the reply names is on this computer: a path of the task's environment in the
   * folder its results are written back into, null for one that has no place here; any other
   * path as it is.
   */
  onThisComputer: (path: string) => string | null;
}

/**
 * What a reply of a cloud task shows of its files. A write-back belongs to the reply of its run
 * (`runId`, the `loopId` of the reply's messages); one whose run has no reply here belongs to the
 * last reply. A conversation moved back to this computer keeps what its cloud replies showed.
 */
export function useCloudReply({ conversationId, loopId, presented, cloudConversation, isLastGroup, isLastGroupOfLoop }: {
  conversationId: string;
  loopId: string | undefined;
  presented: readonly PresentedFile[];
  cloudConversation: boolean;
  isLastGroup: boolean;
  isLastGroupOfLoop: boolean;
}): CloudReply {
  const all = useCloudTaskStore((s) => s.writeBackTurns[conversationId] ?? NO_TURNS);
  const results = useCloudTaskStore((s) => s.resultFiles[conversationId]);
  const workspacePath = useChatStore((s) => s.conversations[conversationId]?.workspacePath ?? null);

  const ofReply = useMemo(() => {
    if (all.length === 0) return NO_TURNS;
    if (!isLastGroup) return all.filter((turn) => turn.runId !== undefined && turn.runId === loopId);
    const shown = new Set(useChatStore.getState().conversations[conversationId]?.messages.map((message) => message.loopId));
    return all.filter((turn) => turn.runId === undefined || turn.runId === loopId || !shown.has(turn.runId));
  }, [all, conversationId, isLastGroup, loopId]);

  const files = useMemo(() => {
    if (!cloudConversation || !results) return NO_FILES;
    const everywhere = isLastGroup
      ? collectPresentedFiles(useChatStore.getState().conversations[conversationId]?.messages.flatMap((message) => message.toolCalls ?? []) ?? [])
      : null;
    return replyFiles(presented, results, everywhere);
  }, [cloudConversation, conversationId, isLastGroup, presented, results]);

  const root = ofReply.at(-1)?.root ?? all.at(-1)?.root ?? (cloudConversation && !results ? workspacePath : null);
  const fromCloud = cloudConversation || all.length > 0;
  const onThisComputer = useCallback((path: string) => {
    if (!fromCloud || workspaceRelativePath(path) === null) return path;
    return root === null ? null : writtenBackPath(path, root, Object.assign({}, ...ofReply.map((turn) => turn.asideNames)));
  }, [fromCloud, ofReply, root]);

  return { turns: isLastGroupOfLoop ? ofReply : NO_TURNS, files, writeBacks: all.length, onThisComputer };
}
