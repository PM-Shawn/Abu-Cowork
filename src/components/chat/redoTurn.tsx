import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { planAgain, type RunAgain } from '@/core/cloud/runAgain';
import { isCloudSendUnfinished, locallyWritable, subscribeToHandoffs } from '@/core/cloud/localDispatchHandoff';
import { holdConversationStarts, type StartHold } from '@/core/agent/conversationStartHold';
import { forgetRemovedTurns } from '@/core/cloud/folderRestore';
import { planRedoRestore, restoreForRedo, type RedoOptions } from '@/core/session/redoRestore';
import type { TurnUndoPlan } from '@/core/session/turnUndo';
import { mayWrite } from '@/hooks/useTurnChanges';
import { format, useI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { redoScope, removedChanges } from '@/utils/rewindImpact';
import { announceChatTurnScrollIntent, type ChatTurnScrollIntentSource } from './chatTurnScrollIntent';
import { cloudRedoPlace, filesOfRerun, placeWithResults, startAgain, subscribeToCloudRedo } from './cloudRedo';
import RedoTurnDialog, { type RedoEntry } from './RedoTurnDialog';

export type RedoOutcome = 'started' | 'cancelled' | 'stopped';

/** Whether this computer cuts the conversation and runs it again. */
function runsHere(id: string): boolean {
  const state = useChatStore.getState();
  return locallyWritable(id, state.conversations[id], state.conversationIndex[id]);
}

/** Whether a turn of the conversation can be redone now, by this computer or by the cloud. */
export const canRedoConversation = (id: string): boolean => runsHere(id) || cloudRedoPlace(id) !== undefined;

/** As `canRedoConversation`, for one this computer runs. */
export function useRunsHere(id?: string): boolean {
  const writable = useChatStore(state => !id || locallyWritable(id, state.conversations[id], state.conversationIndex[id]));
  const available = useSyncExternalStore(subscribeToHandoffs, () => !id || runsHere(id));
  const sending = useCloudTaskStore(state => !!id && isCloudSendUnfinished(id, state));
  return writable && available && !sending;
}

export function useCanRedoConversation(id?: string): boolean {
  const here = useRunsHere(id);
  const inCloud = useSyncExternalStore(subscribeToCloudRedo, () => !!id && cloudRedoPlace(id) !== undefined);
  return here || inCloud;
}

const SCROLLS: Record<RedoEntry, ChatTurnScrollIntentSource> = {
  'edit-resend': 'edit-resend', regenerate: 'regenerate', retry: 'run-retry', resend: 'run-retry',
};

export interface RedoRequest {
  conversationId: string;
  entry: RedoEntry;
  /** The message `chatStore.deleteMessagesFrom` truncates from. */
  cutMessageId: string;
  /** Messages the redo needs in the conversation: the one it was pressed on, the one it cuts at. */
  messageIds: string[];
  /** What the turn is asked, for a conversation the cloud runs. */
  asked: Pick<RunAgain, 'words' | 'route' | 'images'>;
  /** Checked before the question and after the answer, for a conversation this computer runs: that its model is usable. */
  canProceed: () => boolean;
  /** Called right before the conversation is cut: for example to close the message editor. */
  onCommit?: () => void;
  /** Called once the conversation is cut: runs the turn again, with the hold the dispatcher releases. */
  start: (startHold: StartHold) => Promise<unknown>;
}

/** The question on the page; it keeps what it showed while it fades. */
interface Question {
  entry: RedoEntry;
  laterTurnsCount: number;
  plan: TurnUndoPlan;
  answer: (confirmed: boolean) => void;
}

/**
 * Redoing a turn (regenerate, edit and resend, retry, resend): the turns from
 * the cut onward are deleted and the turn runs again, and the files those
 * turns changed can be restored first.
 *
 * `redo` plans the restore, asks when files can be restored or later turns
 * would go, and after the answer holds the conversation's new runs while it
 * checks that the redo may still happen, restores the confirmed files, cuts
 * the conversation, forgets the deleted turns' records and starts the run.
 * The hold is handed to `start`; every other way out releases it here.
 * A file that was not restored stops the redo before the cut: the
 * conversation stays as it is and a notice says how many files were restored.
 *
 * In the cloud the server does the same in one step (`tasks.rerun`). Without
 * files to restore the message is on its way at once. With them the question
 * stays, busy, until the server has answered: it is asked again with the new
 * plan when one of the files has changed.
 */
export function useRedoTurn(): { redo: (request: RedoRequest) => Promise<RedoOutcome>; dialog: ReactNode } {
  const { t } = useI18n();
  const mounted = useRef(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [open, setOpen] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  // The option as last set; read after the answer, which arrives outside a render.
  const restoreFilesRef = useRef(false);
  const pending = useRef<Question | null>(null);
  // Ends the wait for the server's answer; the message goes on without the page.
  const leave = useRef<(() => void) | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // The question leaves the page with its owner and is answered no.
      pending.current?.answer(false);
      leave.current?.();
    };
  }, []);

  const changeRestoreFiles = useCallback((next: boolean) => {
    restoreFilesRef.current = next;
    setRestoreFiles(next);
  }, []);

  const ask = useCallback((entry: RedoEntry, laterTurnsCount: number, plan: TurnUndoPlan) => new Promise<boolean>((resolve) => {
    // A question still waiting is answered no by the one that takes its place.
    pending.current?.answer(false);
    const next: Question = {
      entry,
      laterTurnsCount,
      plan,
      answer: (confirmed) => {
        if (pending.current !== next) return;
        pending.current = null;
        resolve(confirmed);
      },
    };
    pending.current = next;
    // Every opening starts with the option checked when there is a file to restore.
    changeRestoreFiles(plan.willRestore.length > 0);
    setQuestion(next);
    setOpen(true);
  }), [changeRestoreFiles]);

  const redoInCloud = useCallback(async ({ conversationId, entry, cutMessageId, asked, onCommit }: RedoRequest): Promise<RedoOutcome> => {
    let place = cloudRedoPlace(conversationId);
    if (!place) {
      useToastStore.getState().addToast({ type: 'info', title: t.cloud.sendUnavailable });
      return 'cancelled';
    }
    if (place.sentFrom) place = await placeWithResults(conversationId, place.cloudId);
    if (!place || !mounted.current) return 'cancelled';
    const { cloudId, line, version } = place;
    const dismiss = () => {
      setBusy(false);
      setOpen(false);
    };
    const { loopIds } = redoScope(useChatStore.getState().conversations[conversationId]?.messages ?? [], cutMessageId);
    let plan = await planAgain({ line, cloudId, fromMessageId: cutMessageId }, version);
    while (plan && mounted.current) {
      const { shown, ownFiles } = await filesOfRerun(conversationId, place, plan, loopIds);
      if (!mounted.current) break;
      let restore: string[] | undefined;
      if (shown.willRestore.length > 0 || plan.laterTurns > 0) {
        if (!(await ask(entry, plan.laterTurns, shown))) return 'cancelled';
        if (restoreFilesRef.current && shown.willRestore.length > 0) restore = shown.willRestore.map(({ path }) => path);
      }
      if (!mounted.current || cloudRedoPlace(conversationId)?.cloudId !== cloudId) break;
      if (restore) setBusy(true);
      const started = await startAgain({
        ...asked, localId: conversationId, cloudId, line, fromMessageId: cutMessageId, version: plan.version, restore,
        ownFiles: restore ? ownFiles : { ...ownFiles, files: [] },
        again: entry === 'edit-resend' ? 'edit' : 'same',
      });
      if (!started) break;
      if (!restore || !mounted.current) started.leave();
      leave.current = started.leave;
      const end = await started.end;
      leave.current = null;
      if (end.outcome === 'refused') {
        dismiss();
        return 'stopped';
      }
      if (end.outcome !== 'filesChanged') {
        onCommit?.();
        dismiss();
        announceChatTurnScrollIntent({ conversationId, source: SCROLLS[entry] });
        return 'started';
      }
      setBusy(false);
      plan = end.plan;
    }
    dismiss();
    return 'cancelled';
  }, [ask, t]);

  const redo = useCallback(async (request: RedoRequest): Promise<RedoOutcome> => {
    const { conversationId } = request;
    const conversation = () => useChatStore.getState().conversations[conversationId];
    if (!runsHere(conversationId)) return redoInCloud(request);
    // Refused before anything is asked: the editor stays open, so the edit survives.
    if (!request.canProceed()) return 'cancelled';
    const isRunning = () => conversation()?.status === 'running';
    const { loopIds: runs, laterTurnsCount } = redoScope(conversation()?.messages ?? [], request.cutMessageId);
    // The results of cloud runs came to this computer as turns of their own.
    const { loopIds, mixed } = removedChanges(runs, useCloudTaskStore.getState().writeBackTurns[conversationId] ?? []);
    const options: RedoOptions = {
      authorize: async path => runsHere(conversationId) && await mayWrite(conversationId, path) && runsHere(conversationId),
      isConversationPresent: () => Boolean(conversation() && runsHere(conversationId)),
      mixed,
    };
    // Read before the plan: the plan waits for a turn that has just ended, and a run that starts
    // during that wait owns the conversation, as one that starts while the question is open does.
    const ranWhenAsked = isRunning();
    const plan = await planRedoRestore(conversationId, loopIds, options);

    let restore = false;
    if (plan.willRestore.length > 0 || laterTurnsCount > 0) {
      if (!(await ask(request.entry, laterTurnsCount, plan))) return 'cancelled';
      restore = restoreFilesRef.current;
    }

    const dismiss = () => {
      setBusy(false);
      setOpen(false);
    };
    const hold = holdConversationStarts(conversationId);
    if (!hold) {
      dismiss();
      return 'cancelled';
    }
    // Once the run is started the question is over; a question asked on this hook during the run is left alone.
    let handedToStart = false;
    try {
      // The question was asked about a conversation at rest. A run that started meanwhile (an IM
      // message, a goal's next round, a message from the pet window) owns the conversation now:
      // the redo would cut its messages away under it. The user can ask again once it has ended.
      const current = conversation();
      const stillRedoable = mounted.current
        && !(isRunning() && !ranWhenAsked)
        && current !== undefined
        && runsHere(conversationId)
        && [...request.messageIds, request.cutMessageId].every((id) => current.messages.some((m) => m.id === id))
        && redoScope(current.messages, request.cutMessageId).laterTurnsCount === laterTurnsCount
        && request.canProceed();
      if (!stillRedoable) return 'cancelled';

      if (restore) {
        setBusy(true);
        const result = await restoreForRedo(conversationId, loopIds, plan.willRestore.map((file) => file.path), options);
        if (result.notDone.length > 0) {
          dismiss();
          useToastStore.getState().addToast({
            type: 'warning',
            title: format(t.chat.undoPartialNotice, { done: result.done, notDone: result.notDone.length }),
          });
          return 'stopped';
        }
        // The conversation may have been deleted while its files were restored.
        if (!conversation()) return 'cancelled';
      }

      if (!conversation() || !runsHere(conversationId)) return 'cancelled';
      request.onCommit?.();
      if (!runsHere(conversationId)) return 'cancelled';
      useChatStore.getState().deleteMessagesFrom(conversationId, request.cutMessageId);
      // The records of the deleted turns go in the conversation's queue, ahead of the new turn's own work.
      void forgetRemovedTurns(conversationId, runs);
      dismiss();
      handedToStart = true;
      await request.start(hold);
      return 'started';
    } finally {
      // The dispatcher releases the hold it was handed; every other way out ends it here.
      hold.release();
      if (!handedToStart) dismiss();
    }
  }, [ask, redoInCloud, t]);

  const dialog = question && (
    <RedoTurnDialog
      open={open}
      entry={question.entry}
      laterTurnsCount={question.laterTurnsCount}
      plan={question.plan}
      restoreFiles={restoreFiles}
      onRestoreFilesChange={changeRestoreFiles}
      busy={busy}
      onConfirm={() => question.answer(true)}
      onCancel={() => {
        setOpen(false);
        question.answer(false);
      }}
    />
  );

  return { redo, dialog };
}
