import { useEffect, useMemo, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useConfirm } from '@/components/ds/confirm-context';
import type { DataLine } from '@/core/cloud/dataLine';
import { redactFailureText } from '@/core/diagnostic/scrub';
import { useI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { ConversationRowFocus } from './conversationRowFocus';
import { claimDelete, deleteUnderWay } from './deleteClaims';
import { UNDO_OFFER_MS } from './undoOffer';

/**
 * 删除会话, chosen in a conversation row's menu (the sidebar's recent tasks and the tasks of a
 * project; there is no other way to delete a conversation).
 *
 * The record is read first. A conversation that can be read is deleted at once, and the recent
 * tasks offer to undo it for a few seconds. One whose record is on disk and cannot be read
 * (`chatStore.loadFailures`) has nothing an undo could bring back, so the user is asked first, by
 * name, once the menu has gone and has given the focus back to the row. A conversation with
 * running background commands is asked about the same way, with their count: the delete stops
 * them, and its undo brings back only the conversation. The answer is checked
 * against the store as it is then: a conversation that has gone meanwhile is left alone, and one
 * that has been read meanwhile is deleted like any other. One delete per conversation at a time,
 * whichever place started it (`deleteClaims`): a row menu starts nothing for a conversation whose
 * delete is under way, and 占用空间 waits for that delete and takes its outcome.
 *
 * The conversation's background commands are stopped, and the stop awaited, before the
 * conversation is deleted. When they cannot be counted or stopped the conversation stays and a
 * notice asks the user to try again: deleting it would leave commands nobody can stop.
 *
 * A conversation that is in the cloud on the paired server, and one whose move to the cloud this
 * computer has sent and not heard back about (`cloudConversationShownBy`), is asked about first,
 * by name, with one question wherever it is deleted from (one question, also when its record
 * cannot be read; its title states the running background commands of the conversation here),
 * once the menu has gone; the answer reads its place again. It is deleted on the server first
 * (`deleteCloudConversation`), which stops its run and removes its results and its folder copy;
 * only once the server has confirmed are the background commands here stopped and the
 * conversation deleted here, so a delete the server does not carry out stops nothing. Both steps
 * here belong to that delete: a list read meanwhile that names the conversation deleted leaves
 * it to them. No undo is offered for it. While the server cannot be reached the conversation
 * stays and a notice says so (`t.cloud.deleteConversationUnreachable`); a request the server
 * refuses leaves it with `t.sidebar.deleteConversationFailed`. The cloud task of a server this
 * computer is no longer paired with is a conversation of this computer.
 */
export interface DeleteConversation {
  /** For the menu item. */
  fromMenu: (convId: string, stillShown?: (cloudId: string | undefined) => boolean) => void;
  /** For the row menus' close hook: the menu has gone. Call it before the hook does anything else. */
  menuClosed: () => void;
  /** A row menu opened: a question that waited for the menu before it is dropped, unasked. */
  menuOpened: () => void;
  /**
   * For 占用空间 in 设置 → 云端: asks the question a cloud conversation is deleted under, by
   * `name`, then deletes the server's conversation `cloudId` and the conversation of this computer
   * that shows it. `stillShown` is read at the answer: false ends it there. Resolves whether the
   * server deleted it.
   */
  ofCloud: (cloudId: string, name: string | (() => string | undefined), stillShown: () => boolean) => Promise<boolean>;
}

// The cloud connection's code loads with the first delete: the sidebar opens with the app.
const cloudDeletion = () => import('@/core/cloud/conversationDeletion');

/** True when the conversation is listed and its record could not be read. */
function isUnreadable(convId: string): boolean {
  const state = useChatStore.getState();
  return state.conversationIndex[convId] !== undefined
    && state.conversations[convId] === undefined
    && state.loadFailures[convId] === true;
}

export function useDeleteConversation(rowFocus: ConversationRowFocus, offersUndo: boolean): DeleteConversation {
  const { t, format } = useI18n();
  const confirm = useConfirm();
  // The menu the delete was chosen from is still on its way out, and the conversation whose
  // question waits for it.
  const menuClosing = useRef(false);
  const parked = useRef<(() => void) | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const latest = useRef({ t, format, confirm, rowFocus, offersUndo });
  useEffect(() => { latest.current = { t, format, confirm, rowFocus, offersUndo }; });

  return useMemo(() => {
    const chat = useChatStore.getState;
    // The host's text goes to the log only, as redacted text; the notice says what did not happen.
    const reportFailure = (err: unknown) => {
      console.warn(
        '[useDeleteConversation] background commands could not be counted or stopped:',
        redactFailureText(err instanceof Error ? err.message : String(err)),
      );
      useToastStore.getState().addToast({ type: 'error', title: latest.current.t.sidebar.deleteConversationFailed });
    };
    // The question about a delete that needs one, by the conversation's name, taken before asking.
    // A cloud conversation gets one text wherever it is deleted from (the sidebar, 占用空间);
    // running background commands are stated in the title.
    const askAbout = (name: string, runningCommands: number, unreadable: boolean, inCloud: boolean): Promise<boolean> => {
      const { t: words, format: fill, confirm: ask } = latest.current;
      const one = runningCommands === 1;
      // One question when several reasons hold: no undo is offered for an unreadable record.
      const message = inCloud
        ? fill(words.cloud.management.deleteConversationMessage, { name })
        : !unreadable
          ? (one ? words.sidebar.deleteWithBackgroundCommandsMessageOne : words.sidebar.deleteWithBackgroundCommandsMessage)
          : runningCommands > 0
            ? fill(one
              ? words.sidebar.deleteUnreadableWithBackgroundCommandsMessageOne
              : words.sidebar.deleteUnreadableWithBackgroundCommandsMessage, { name })
            : fill(words.sidebar.deleteUnreadableMessage, { name });
      return ask({
        title: runningCommands > 0
          ? (one
            ? words.sidebar.deleteWithBackgroundCommandsTitleOne
            : fill(words.sidebar.deleteWithBackgroundCommandsTitle, { count: runningCommands }))
          : inCloud ? words.cloud.management.deleteConversationTitle : words.sidebar.deleteUnreadableTitle,
        message,
        confirmLabel: words.common.delete,
        tone: 'danger',
      });
    };
    const stopCommands = async (convId: string): Promise<boolean> => {
      try {
        await invoke('background_command_stop_conversation', { conversationId: convId });
        return true;
      } catch (err) {
        reportFailure(err);
        return false;
      }
    };
    // What is done here for a delete: the background commands of the conversation are stopped,
    // the stop awaited, and the conversation deleted. `undo` offers to bring it back, where the
    // place of the delete offers that. Resolves whether the conversation was deleted here.
    const removeHere = async (convId: string, undo: boolean, focusAfterDelete?: () => void, stopped = false): Promise<boolean> => {
      if (!stopped && !await stopCommands(convId)) return false;
      if (chat().conversationIndex[convId] === undefined) return false;
      const current = latest.current;
      // Null for a conversation that is not in memory: nothing to offer back.
      const json = undo && current.offersUndo ? chat().exportConversation(convId) : null;
      // The write-backs the conversation shows go with it, and come back with it.
      const writeBacks = json ? useCloudTaskStore.getState().writeBackTurns[convId] : undefined;
      const bringBack = () => {
        if (!json) return;
        const restored = chat().importConversation(json, { restoringDeleted: true });
        if (restored !== null && writeBacks) useCloudTaskStore.getState().setWriteBackTurns(restored, writeBacks);
      };
      chat().deleteConversation(convId);
      focusAfterDelete?.();
      if (json) {
        // One offer at a time: the notification list shows equal notifications as one, the newest,
        // with its time started again. So only the last delete can be undone.
        useToastStore.getState().addToast({
          type: 'info',
          title: current.t.sidebar.conversationDeleted,
          duration: UNDO_OFFER_MS,
          actions: [{ label: current.t.sidebar.undo, onClick: bringBack }],
        });
      }
      return true;
    };
    // The delete itself, once nothing is left to ask: of the conversation `convId` of this computer,
    // of the server's conversation `cloudId`, or of both when the first shows the second. A cloud
    // conversation is deleted on the server first, and what is done here belongs to that delete
    // (`deleteCloudConversation`), so a delete the server does not carry out stops nothing here and
    // a list read meanwhile leaves the conversation to it. The server has removed the results and
    // the folder copy of a cloud conversation: no undo for it. A cloud task a send asked for may be
    // created, and join the conversation, while its background commands stop: the link is read
    // again after the stop, and that task is deleted on the server with the conversation. `claim`
    // takes the server's conversation into the delete, and `line` is the server data it was shown
    // from when the user was asked. Resolves whether the delete happened where it was asked for first.
    const carryOut = async (
      convId: string | undefined, cloudId: string | undefined, line: DataLine | null,
      claim: (cloudId: string) => boolean, focusAfterDelete?: () => void,
    ): Promise<boolean> => {
      let target = cloudId;
      let targetLine = line;
      const { cloudConversationShownBy, deleteCloudConversation, shownLine } = await cloudDeletion();
      if (target === undefined) {
        if (convId === undefined || !await stopCommands(convId)) return false;
        target = cloudConversationShownBy(convId);
        if (target === undefined) return removeHere(convId, true, focusAfterDelete, true);
        if (!claim(target)) return false;
        targetLine = shownLine();
      }
      const outcome = await deleteCloudConversation(target, targetLine, async () => {
        if (convId !== undefined) await removeHere(convId, false, focusAfterDelete);
      });
      if (outcome === 'deleted') return true;
      const words = latest.current.t;
      useToastStore.getState().addToast({
        type: 'error',
        title: outcome === 'unreachable' ? words.cloud.deleteConversationUnreachable : words.sidebar.deleteConversationFailed,
      });
      return false;
    };
    const remove = async (
      convId: string, menuHasGone: boolean, focusAfterDelete: () => void,
      stillShown?: (cloudId: string | undefined) => boolean,
    ) => {
      const claim = claimDelete(convId);
      if (!claim) return;
      let deleted = false;
      try {
        if (!menuHasGone) await chat().loadConversation(convId);
        let runningCommands: number;
        try {
          runningCommands = await invoke<number>('background_command_running_count', { conversationId: convId });
        } catch (err) {
          reportFailure(err);
          return;
        }
        const { cloudConversationShownBy, shownLine } = await cloudDeletion();
        const unreadable = isUnreadable(convId);
        // Nothing brings back a cloud conversation: the server removes its results and its folder copy.
        const shown = cloudConversationShownBy(convId);
        const line = shownLine();
        if (stillShown && !stillShown(shown)) return;
        const inCloud = shown !== undefined;
        // Another place is deleting the server's conversation this one shows: that delete takes this one with it.
        if (shown !== undefined && !claim.also(shown)) return;
        if (unreadable || runningCommands > 0 || inCloud) {
          if (!menuHasGone && menuClosing.current) {
            // The close hook asks: a question opened now would take the focus from a menu that
            // is leaving, and give it back to nothing.
            parked.current = () => { void remove(convId, true, focusAfterDelete, stillShown); };
            return;
          }
          if (!mounted.current) return;
          const entry = chat().conversationIndex[convId];
          if (!entry || (stillShown && !entry.title.trim())) return;
          // The name is taken before asking; the answer is checked against the store below.
          const confirmed = await askAbout(entry.title, runningCommands, unreadable, inCloud);
          if (!confirmed || !mounted.current) return;
          if (chat().conversationIndex[convId] === undefined) return;
        }
        // Read again at the answer: a conversation that left the cloud meanwhile is deleted here only.
        const cloudId = cloudConversationShownBy(convId);
        if (stillShown && !stillShown(cloudId)) return;
        if (cloudId !== undefined && !claim.also(cloudId)) return;
        deleted = await carryOut(convId, cloudId, line, (joined) => claim.also(joined), focusAfterDelete);
      } finally {
        claim.release(deleted);
      }
    };
    return {
      ofCloud: async (cloudId, name, stillShown) => {
        const { localConversationShowing, shownLine } = await cloudDeletion();
        const line = shownLine();
        const shownBy = localConversationShowing(cloudId);
        // A delete of the same conversation that another place started is waited for: nothing is
        // asked and nothing is sent a second time.
        const first = deleteUnderWay(cloudId) ?? (shownBy !== undefined ? deleteUnderWay(shownBy) : undefined);
        if (first) return first;
        const claim = claimDelete(cloudId);
        if (!claim) return false;
        if (shownBy !== undefined) claim.also(shownBy);
        let deleted = false;
        try {
          let runningCommands = 0;
          if (shownBy !== undefined) {
            try {
              runningCommands = await invoke<number>('background_command_running_count', { conversationId: shownBy });
            } catch (err) {
              reportFailure(err);
              return false;
            }
          }
          const currentName = typeof name === 'function' ? name() : name;
          if (!mounted.current || !currentName?.trim() || !await askAbout(currentName, runningCommands, false, true)) return false;
          if (!mounted.current || !stillShown()) return false;
          // Read again at the answer: the conversation of this computer may have gone meanwhile.
          deleted = await carryOut(localConversationShowing(cloudId), cloudId, line, (joined) => claim.also(joined));
          return deleted;
        } finally {
          claim.release(deleted);
        }
      },
      fromMenu: (convId, stillShown) => {
        menuClosing.current = true;
        parked.current = null;
        void remove(convId, false, latest.current.rowFocus.capture(convId), stillShown);
      },
      menuClosed: () => {
        menuClosing.current = false;
        const resume = parked.current;
        parked.current = null;
        // After this hook the menu hands the focus back to the row; the question opens after that.
        if (resume) queueMicrotask(resume);
      },
      menuOpened: () => {
        menuClosing.current = false;
        parked.current = null;
      },
    };
  }, []);
}
