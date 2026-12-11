/**
 * Cloud tasks on this computer. A cloud task is shown in a conversation of this computer (its
 * local id); the server names the same task by its own conversation id. `links` joins the two
 * and `writeBackTurns` keeps the write-backs shown in each conversation: both are persisted.
 * Everything else is the server's state as last heard (`conversations.list`, `run.state`) and
 * the state of sends in progress, and is held in memory only.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useShallow } from 'zustand/react/shallow';
import type { FileChange, UploadRecord, CloudTaskRequest } from '@/core/cloud/uploadRecords';
import type { WriteBackResult } from '@/core/cloud/writeBack';

type WriteBackDone = Extract<WriteBackResult, { status: 'done' }>;

export type CloudRunState =
  | 'queued'
  | 'uploading'
  | 'running'
  | 'waiting'
  | 'retrying'
  | 'finished'
  | 'failed'
  | 'stopped';

export type CloudWaitingFor =
  | 'approval'
  | 'question'
  | 'localStep'
  | 'login'
  | 'verification'
  | 'payment'
  | 'outcome';

/** A conversation of the server, keyed by the server's conversation id. */
export interface CloudConversationState {
  id: string;
  title: string;
  location: 'cloud' | 'device';
  deviceId?: string;
  status: CloudRunState;
  updatedAt: number;
  workspaceKind?: 'upload' | 'cloudFolder' | 'empty';
  origin?: { deviceId: string; path?: string };
  writeBackPending?: boolean;
  queuePosition?: number;
  waitingFor?: CloudWaitingFor;
  pendingDetail?: Record<string, unknown>;
}

/** What a cloud task needs to be sent again after a failed attempt. */
export interface CloudSendRequest {
  task: CloudTaskRequest;
  localFolderPath: string | null;
  cloudFolderId?: string;
  /** Files of this computer attached in the composer, images included, that go with the task. */
  attachments: string[];
  /** The id of the user message the send added to the conversation. */
  messageId: string;
}

/** A send of this computer that has not created its cloud task yet, keyed by local id. */
export interface CloudSendState {
  phase: 'preparing' | 'uploading' | 'failed' | 'noSpace';
  sentBytes: number;
  totalBytes: number;
  request: CloudSendRequest;
  record?: UploadRecord;
  failure?: CloudSendFailure;
  neededBytes?: number;
  freeBytes?: number;
}

/**
 * Why a send stopped: the connection to the server dropped, an attachment is a sensitive file,
 * the cloud folder already holds another spelling of an attachment's name, a folder there holds
 * an attachment's name, a file there holds the name of a folder on its way, or what else went wrong.
 */
export type CloudSendFailure =
  | { kind: 'offline' }
  | { kind: 'excluded' }
  | { kind: 'nameConflict' }
  | { kind: 'nameTakenByFolder' }
  | { kind: 'nameTakenByFile' }
  | { kind: 'other'; message: string };

export interface CloudUploadRequest {
  /** The upload record's `clientRequestId` in the main process. */
  clientRequestId: string;
  messageId: string;
}

/** One write-back shown in a conversation: its turn of changes and what was kept aside. */
export interface CloudWriteBackTurn {
  /** The turn of changes it recorded for undo; null when this pass had no file left to write. */
  loopId: string | null;
  /** Relative path → name of the cloud version saved beside it. */
  asideNames: Record<string, string>;
  /** Files the cloud task deleted that were kept because they changed here. */
  keptFiles: string[];
  /** Files the write-back left in the cloud (no computer can write them as they are), with why. */
  excluded?: WriteBackDone['excluded'];
}

export interface CloudFolderSummary {
  id: string;
  name: string;
  createdAt: number;
}

interface CloudTaskState {
  /** Local conversation id → the server's conversation id. Persisted. */
  links: Record<string, string>;
  /** Local conversation id → its write-backs, oldest first. Persisted. */
  writeBackTurns: Record<string, CloudWriteBackTurn[]>;
  /**
   * Local conversation id → its upload that has not created the task yet. Persisted: the main
   * process resumes the upload after a restart, and the conversation is joined to the task it
   * creates.
   */
  uploadRequests: Record<string, CloudUploadRequest>;
  /** Server conversation id → its state. */
  conversations: Record<string, CloudConversationState>;
  /** Local conversation id → its send in progress. */
  sends: Record<string, CloudSendState>;
  /** Local conversation ids whose original folder is gone. */
  needsFolder: Record<string, true>;
  /** Local conversation id → the result files of a task without a folder. */
  resultFiles: Record<string, FileChange[]>;
  cloudFolders: CloudFolderSummary[];
}

interface CloudTaskActions {
  link: (localId: string, cloudId: string) => void;
  /** The conversation no longer shows a cloud task: it moved back to this computer. */
  unlink: (localId: string) => void;
  setUploadRequest: (localId: string, request: CloudUploadRequest | null) => void;
  setConversations: (items: CloudConversationState[]) => void;
  applyRunState: (event: {
    conversationId: string;
    state: CloudRunState;
    queuePosition?: number;
    waitingFor?: CloudWaitingFor;
    pendingDetail?: Record<string, unknown>;
  }) => void;
  setSend: (localId: string, send: CloudSendState | null) => void;
  addWriteBackTurn: (localId: string, turn: CloudWriteBackTurn) => void;
  setNeedsFolder: (localId: string, needsFolder: boolean) => void;
  setResultFiles: (localId: string, files: FileChange[]) => void;
  setCloudFolders: (folders: CloudFolderSummary[]) => void;
}

type CloudTaskStore = CloudTaskState & CloudTaskActions;

export const useCloudTaskStore = create<CloudTaskStore>()(
  persist(
    (set) => ({
      links: {},
      writeBackTurns: {},
      uploadRequests: {},
      conversations: {},
      sends: {},
      needsFolder: {},
      resultFiles: {},
      cloudFolders: [],

      link: (localId, cloudId) => set((state) => ({ links: { ...state.links, [localId]: cloudId } })),

      unlink: (localId) => set((state) => {
        const links = { ...state.links };
        delete links[localId];
        return { links };
      }),

      setUploadRequest: (localId, request) => set((state) => {
        const next = { ...state.uploadRequests };
        if (request === null) delete next[localId];
        else next[localId] = request;
        return { uploadRequests: next };
      }),

      setConversations: (items) => set((state) => {
        const next: Record<string, CloudConversationState> = {};
        for (const item of items) {
          // The list carries the queue place and the waiting reason; what a wait is about
          // (the site to sign in to) comes with `run.state` only, and stays while the wait lasts.
          const existing = state.conversations[item.id];
          next[item.id] = {
            ...item,
            pendingDetail: item.status === 'waiting' && existing?.waitingFor === item.waitingFor ? existing?.pendingDetail : undefined,
          };
        }
        return { conversations: next };
      }),

      applyRunState: ({ conversationId, state: runState, queuePosition, waitingFor, pendingDetail }) => set((state) => {
        const existing = state.conversations[conversationId];
        return {
          conversations: {
            ...state.conversations,
            [conversationId]: {
              id: conversationId,
              title: existing?.title ?? '',
              location: existing?.location ?? 'cloud',
              deviceId: existing?.deviceId,
              updatedAt: existing?.updatedAt ?? 0,
              workspaceKind: existing?.workspaceKind,
              origin: existing?.origin,
              writeBackPending: existing?.writeBackPending,
              status: runState,
              queuePosition: runState === 'queued' ? queuePosition : undefined,
              waitingFor: runState === 'waiting' ? waitingFor : undefined,
              pendingDetail: runState === 'waiting' ? pendingDetail : undefined,
            },
          },
        };
      }),

      setSend: (localId, send) => set((state) => {
        const next = { ...state.sends };
        if (send === null) delete next[localId];
        else next[localId] = send;
        return { sends: next };
      }),

      addWriteBackTurn: (localId, turn) => set((state) => ({
        writeBackTurns: { ...state.writeBackTurns, [localId]: [...(state.writeBackTurns[localId] ?? []), turn] },
      })),

      setNeedsFolder: (localId, needsFolder) => set((state) => {
        const next = { ...state.needsFolder };
        if (needsFolder) next[localId] = true;
        else delete next[localId];
        return { needsFolder: next };
      }),

      setResultFiles: (localId, files) => set((state) => ({
        resultFiles: { ...state.resultFiles, [localId]: files },
      })),

      setCloudFolders: (cloudFolders) => set({ cloudFolders }),
    }),
    {
      name: 'abu-cloud-tasks',
      version: 1,
      partialize: (state) => ({ links: state.links, writeBackTurns: state.writeBackTurns, uploadRequests: state.uploadRequests }),
    },
  ),
);

/** The local conversation that shows a cloud conversation, if this computer has one. */
export function localIdForCloud(links: Record<string, string>, cloudId: string): string | undefined {
  for (const [localId, linked] of Object.entries(links)) if (linked === cloudId) return localId;
  return undefined;
}

/**
 * Shows a write-back in the conversation `localId`: the choice of a folder when the original one
 * is gone, else its turn of changes, the files kept or saved aside and the files left in the cloud.
 */
export function showWriteBackInConversation(localId: string, result: WriteBackResult): void {
  const store = useCloudTaskStore.getState();
  if (result.status === 'needsFolder') {
    store.setNeedsFolder(localId, true);
    return;
  }
  store.setNeedsFolder(localId, false);
  const keptFiles = result.applied.filter((entry) => entry.outcome === 'skipped').map((entry) => entry.path);
  if (result.loopId !== null || keptFiles.length > 0 || Object.keys(result.asideNames).length > 0 || result.excluded.length > 0) {
    store.addWriteBackTurn(localId, { loopId: result.loopId, asideNames: result.asideNames, keptFiles, excluded: result.excluded });
  }
}

/** The server's state of the cloud task a local conversation shows. */
export function useLinkedCloudConversation(localId: string | null | undefined): CloudConversationState | undefined {
  return useCloudTaskStore((state) => {
    const cloudId = localId ? state.links[localId] : undefined;
    return cloudId ? state.conversations[cloudId] : undefined;
  });
}

/** Conversations of this computer whose cloud task waits for the person, most recent first. */
export function useCloudWaitingConversations(): string[] {
  return useCloudTaskStore(useShallow((state) => Object.entries(state.links)
    .flatMap(([localId, cloudId]) => {
      const conversation = state.conversations[cloudId];
      return conversation?.status === 'waiting' ? [{ localId, updatedAt: conversation.updatedAt }] : [];
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((entry) => entry.localId)));
}

/** Whether a local conversation shows a cloud task (sent, or being sent). */
export function useIsCloudConversation(localId: string | null | undefined): boolean {
  return useCloudTaskStore((state) => Boolean(localId && (state.links[localId] || state.sends[localId] || state.uploadRequests[localId])));
}
