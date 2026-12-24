/**
 * Cloud tasks on this computer. A cloud task is shown in a conversation of this computer (its
 * local id); the server names the same task by its own conversation id. `links` joins the two,
 * with the server that holds the task, and `writeBackTurns` keeps the write-backs shown in each
 * conversation. These, the unfinished uploads and the markers for unread runs survive restarts.
 */
import type { ConversationSnapshot, events, methods, TeamDefinition } from '@abu/protocol';
import type { z } from 'zod';
import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type { UploadRecord, CloudTaskRequest } from '@/core/cloud/uploadRecords';
import type { DataLine } from '@/core/cloud/dataLine';
import type { LocalOffer, LocalTask, Operation, OperationKind } from '@/core/cloud/operations';
import type { CloudResultFile } from '@/core/cloud/resultFiles';
import type { WriteBackResult } from '@/core/cloud/writeBack';
import type { CloudSnapshot } from '@/core/cloud/connection';
import type { GoalActivation } from '@/core/goal/goalActivation';
import type { GoalState } from '@/core/goal/goalTypes';
import type { RunFailureReason } from '@/core/cloud/runFailure';

type WriteBackDone = Extract<WriteBackResult, { status: 'done' }>;
type ListedConversations = z.output<typeof methods['conversations.list']['result']>['items'];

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
  proposal?: z.output<typeof events['run.state']>['proposal'];
  inputId?: string;
  /** The message of the run that waits its turn, runs or waits for the person. */
  activeInputId?: string;
  queuedInputs?: ListedConversations[number]['queuedInputs'];
  id: string;
  runId?: string;
  title: string;
  location: 'cloud' | 'device';
  deviceId?: string;
  deviceName?: string;
  remoteControl?: ListedConversations[number]['remoteControl'];
  status: CloudRunState;
  updatedAt: number;
  workspaceKind?: 'upload' | 'cloudFolder' | 'empty';
  cloudFolderId?: string;
  origin?: { deviceId: string; path?: string };
  writeBackPending?: boolean;
  queuePosition?: number;
  waitingFor?: CloudWaitingFor;
  pendingId?: string;
  pendingRevision?: number;
  pendingDetail?: Record<string, unknown>;
  pendingResponse?: 'busy' | 'handled' | 'offline';
  /** Why the last run failed, as the server named it; only on a failed conversation. */
  reason?: RunFailureReason;
  /** The last run is a `/compact`, and how it stands. */
  compaction?: ListedConversations[number]['compaction'];
  serverId?: string;
  listRevision?: number;
  listOrigin?: CloudListOrigin;
  contentRevision?: number;
}

/** A cloud conversation's goal, kept and driven by the server: the goal and its activation. */
export interface CloudGoal {
  state: GoalState;
  activation: GoalActivation | null;
}

/** The model and the team the next run of a cloud conversation takes and the permission mode it works under now, as the server holds them. */
export type CloudTaskSettings = Pick<ListedConversations[number], 'model' | 'permissionMode' | 'team'>;

/** What the last model request of a cloud conversation took of the context window. */
export type CloudContextUsage = NonNullable<ListedConversations[number]['contextUsage']>;

export type CloudListEvent = CloudRunEvent | { conversationId: string; goal: CloudGoal | null }
  | { conversationId: string; settings: CloudTaskSettings } | { conversationId: string; usage: CloudContextUsage };

/** What a cloud task needs to be sent again after a failed attempt. */
export interface CloudSendRequest {
  task: CloudTaskRequest;
  localFolderPath: string | null;
  cloudFolderId?: string;
  /** Files of this computer attached in the composer, images included, that go with the task. */
  attachments: string[];
  /** The id of the user message the send added to the conversation. */
  messageId: string;
  /** The objective of `/goal <objective>` that started the task: its goal, set once the task exists. */
  goalObjective?: string;
}

/** A later message of a cloud conversation, until the conversation as the server has it shows it. */
export interface CloudMessage {
  /** Its record in the main process, and the offer made of it. */
  opId: string;
  messageId: string;
  /** The conversation of the server it is for; one that was only written on this computer may have none. */
  origin?: { line: DataLine; conversationId: string };
  task: LocalTask;
  /** It has been in the message field, or was put aside from there. */
  aside?: true;
  /**
   * `returning`: the person took it back and the server has not said yet whether it has it.
   * `accepted`: the server has it. `offered`: the cloud does not run it, and it waits for the person.
   */
  state: 'sending' | 'returning' | 'accepted' | 'offered';
  /** The server takes it once the conversation is free. */
  busy?: boolean;
  /** Why it is not on its way. */
  failure?: CloudSendFailure;
  /** Why trying again can help. */
  problem?: Operation['problem'];
  space?: { neededBytes: number; freeBytes: number };
}

/** A request about a cloud conversation, other than a message, that has no answer yet. */
export interface CloudRequest {
  opId: string;
  kind: OperationKind;
  line: DataLine;
  /** The message it decides about. */
  messageId?: string;
}

/** What the last snapshot of a conversation on the server said besides its files, and the server data it was read from. */
export type CloudCopy = Omit<ConversationSnapshot, 'files'> & { line: DataLine };

/** A send of this computer that has not created its cloud task yet, keyed by local id. */
export interface CloudSendState {
  phase: 'preparing' | 'uploading' | 'failed' | 'noSpace';
  sentBytes: number;
  totalBytes: number;
  request: CloudSendRequest;
  /** The record the main process keeps of a new task (`operations.ts`); absent until its files are read. */
  opId?: string;
  /** The person took the task back, and the server has not said yet whether it began. */
  withdrawing?: boolean;
  record?: UploadRecord;
  failure?: CloudSendFailure;
  neededBytes?: number;
  freeBytes?: number;
}

/**
 * Why a send stopped: the connection to the server dropped, an attachment is a sensitive file,
 * the cloud folder already holds another spelling of an attachment's name, a folder there holds
 * an attachment's name, a file there holds the name of a folder on its way, a file of the folder
 * changed after it was read, the server holds too many unfinished uploads, the task belongs to
 * another server or to data the server no longer has, a failure the app words for the person
 * itself (`described`), or what else went wrong, which the console keeps. A new task goes on by
 * itself once the server is back (`waiting`, `asked`: the server may have it already), and so does
 * the question whether a task that was taken back began (`unconfirmed`).
 */
export type CloudSendFailure =
  | { kind: 'offline' }
  | { kind: 'waiting'; asked: boolean }
  | { kind: 'unconfirmed'; busy: boolean }
  | { kind: 'tooManyUploads' }
  | { kind: 'otherServer' }
  | { kind: 'excluded' }
  | { kind: 'nameConflict' }
  | { kind: 'nameTakenByFolder' }
  | { kind: 'nameTakenByFile' }
  | { kind: 'sourceChanged' }
  | { kind: 'described'; message: string }
  | { kind: 'other' };

export interface CloudUploadRequest {
  /** The upload record's `clientRequestId` in the main process. */
  clientRequestId: string;
  messageId: string;
  /** The objective of `/goal <objective>` that started the task, set as its goal once the upload ends. */
  goalObjective?: string;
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
  /** The run whose reply shows it, the `loopId` of that reply's messages; without one the last reply does. */
  runId?: string;
  /** The folder the results were written into. */
  root?: string;
}

export interface CloudFolderSummary {
  id: string;
  name: string;
  createdAt: number;
}

/**
 * The cloud task a conversation of this computer shows: the server's conversation id, and the
 * server that holds it. The conversation shows the task only while this computer is paired with
 * that server; paired with another server or with none, it is a conversation of this computer.
 */
export interface CloudTaskLink {
  cloudId: string;
  serverId: string;
}

interface CloudTaskState {
  /** Server conversation id → unfinished run (false) or unread end (true). Read ends have no entry. */
  runHistory: Record<string, { serverId?: string; dataEpoch?: string; unread: boolean }>;
  concurrency?: { serverId: string; revision: number; limit: number };
  /** Local conversation id → the cloud task it shows. Persisted. */
  links: Record<string, CloudTaskLink>;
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
  /** Server conversation id → its goal (`conversations.list`, `goal.changed`). */
  goals: Record<string, CloudGoal>;
  /** Server conversation id → its model, permission mode and team (`conversations.list`, `conversation.settings`). */
  settings: Record<string, CloudTaskSettings>;
  /** The teams of cloud conversations that this computer does not have, by id, as the server gave them (`teams.get`). */
  teams: Record<string, TeamDefinition>;
  /** Server conversation id → its context use (`conversations.list`, `conversation.usage`). */
  contextUsage: Record<string, CloudContextUsage>;
  /** Server conversation ids whose changed model, permission mode or team this computer is sending. */
  savingSettings: Record<string, true>;
  /** Local conversation id → its send in progress. */
  sends: Record<string, CloudSendState>;
  /** Local conversation id → the message of a new task the cloud did not run, until the person decides about it. */
  offers: Record<string, LocalOffer>;
  /** Local conversation id → the later messages the conversation on the server does not show yet, in the order they were sent. */
  messages: Record<string, CloudMessage[]>;
  /** Server conversation id → what this computer asked about it and has no answer to. */
  asking: Record<string, CloudRequest[]>;
  /** Server conversation id → what its last snapshot said of its messages. */
  copies: Record<string, CloudCopy>;
  /** Local conversation ids whose original folder is gone. */
  needsFolder: Record<string, true>;
  /** Local conversation id → the files of a task without a folder of this computer. */
  resultFiles: Record<string, CloudResultFile[]>;
  /** Server conversation ids this computer had the server delete, until the next list is read. */
  deletedHere: Record<string, true>;
  cloudFolders: CloudFolderSummary[];
  /** Whose list `conversations` was read as: the server, this computer's device there, and the server's data epoch. */
  listedUnder?: CloudListOrigin;
}

export interface CloudListOrigin {
  serverId: string;
  deviceId: string;
  dataEpoch: string;
}

export interface CloudRunEvent {
  proposal?: CloudConversationState['proposal'];
  generatedTitle?: string;
  queuedInputs?: ListedConversations[number]['queuedInputs'];
  inputId?: string;
  activeInputId?: string;
  conversationId: string;
  runId?: string;
  state: CloudRunState;
  queuePosition?: number;
  waitingFor?: CloudWaitingFor;
  pendingId?: string;
  pendingRevision?: number;
  pendingDetail?: Record<string, unknown>;
  reason?: RunFailureReason;
  compaction?: CloudConversationState['compaction'];
}

/**
 * `live`: the state just arrived as an event. Its run is in the cloud, also when the last list
 * still names a computer for the conversation (it was handed to the cloud a moment ago).
 */
function observeRun(history: CloudTaskState['runHistory'], item: CloudConversationState, dataEpoch?: string, live = false) {
  const { id, serverId, status } = item;
  const previous = history[id];
  const ended = status === 'finished' || status === 'stopped' || status === 'failed';
  const known = previous && previous.serverId === serverId
    && (!dataEpoch || !previous.dataEpoch || dataEpoch === previous.dataEpoch);
  // A compaction is no turn: its end is nothing to read, and an end that was not read yet stays so.
  if (item.compaction && known && previous.unread) return;
  if ((!live && item.location !== 'cloud') || (ended && (!known || item.compaction))) delete history[id];
  else history[id] = { serverId, dataEpoch: dataEpoch ?? (known ? previous.dataEpoch : undefined), unread: ended };
}

function listedSettings({ model, permissionMode, team }: ListedConversations[number]): CloudTaskSettings | undefined {
  return model || permissionMode || team ? { model, permissionMode, team } : undefined;
}

function listedConversation({ goal: _goal, model: _model, permissionMode: _permissionMode, team: _team, contextUsage: _usage, pending, ...item }: ListedConversations[number],snapshot?: CloudSnapshot, dataEpoch = snapshot?.dataEpoch): CloudConversationState {
  return {
    ...item, serverId: snapshot?.server?.serverId, listRevision: snapshot?.revision,
    listOrigin: snapshot?.server && dataEpoch ? { serverId: snapshot.server.serverId, deviceId: snapshot.server.deviceId, dataEpoch } : undefined,
    pendingId: pending?.id, pendingRevision: pending?.revision, pendingDetail: pending?.detail,
  };
}

function preserveResponse(previous: CloudConversationState, item: CloudConversationState) {
  if (sameWait(previous, item) && (previous.listRevision === undefined || previous.listRevision === item.listRevision)
    && previous.pendingResponse !== 'offline') {
    item.pendingResponse = previous.pendingResponse;
  }
}

function sameWait(previous: CloudConversationState | undefined, item: CloudConversationState): boolean {
  return !!previous && previous.serverId === item.serverId && item.status === 'waiting'
    && previous.waitingFor === item.waitingFor && previous.pendingId === item.pendingId
    && previous.pendingRevision === item.pendingRevision;
}

function applyEvent(previous: CloudConversationState | undefined, event: CloudRunEvent, serverId = previous?.serverId): CloudConversationState {
  const waiting = event.state === 'waiting';
  const item: CloudConversationState = {
    id: event.conversationId, title: '', location: 'cloud', updatedAt: 0,
    ...(previous?.serverId === serverId ? previous : undefined),
    serverId, status: event.state, runId: event.runId, inputId: event.state === 'failed' ? event.inputId : undefined,
    activeInputId: event.activeInputId,
    ...(event.generatedTitle && { title: event.generatedTitle }),
    proposal: event.proposal,
    queuedInputs: event.queuedInputs,
    queuePosition: event.state === 'queued' ? event.queuePosition : undefined,
    waitingFor: waiting ? event.waitingFor : undefined,
    pendingId: waiting ? event.pendingId : undefined,
    pendingRevision: waiting ? event.pendingRevision : undefined,
    pendingDetail: waiting ? event.pendingDetail : undefined,
    reason: event.state === 'failed' ? event.reason : undefined,
    compaction: event.compaction,
  };
  if (!sameWait(previous, item)) item.pendingResponse = undefined;
  return item;
}

interface CloudTaskActions {
  /** The conversation `localId` shows the cloud task `cloudId` of the server `serverId`. */
  link: (localId: string, cloudId: string, serverId: string) => void;
  /** The conversation no longer shows a cloud task: it moved back to this computer. */
  unlink: (localId: string) => void;
  setUploadRequest: (localId: string, request: CloudUploadRequest | null) => void;
  /** The server's list, read on the connection of `snapshot` under the server's `dataEpoch`. */
  setConversations: (items: ListedConversations, snapshot?: CloudSnapshot, events?: CloudListEvent[], dataEpoch?: string) => void;
  setConversationMetadata: (entry: ListedConversations[number], snapshot: CloudSnapshot, latest?: CloudRunEvent, dataEpoch?: string) => void;
  /**
   * The server deleted its conversation `cloudId`: its state and its goal go. `deletedHere` says
   * this computer asked for the delete.
   */
  forgetConversation: (cloudId: string, options?: { deletedHere?: boolean }) => void;
  /** The conversation `localId` of this computer was deleted: what it kept of its cloud task goes. */
  forgetLocal: (localId: string) => void;
  applyRunState: (event: CloudRunEvent, serverId?: string) => void;
  markRunRead: (cloudId: string) => void;
  setPendingResponse: (item: CloudConversationState, response: CloudConversationState['pendingResponse']) => boolean;
  applyGoal: (conversationId: string, goal: CloudGoal | null) => void;
  applySettings: (conversationId: string, settings: CloudTaskSettings) => void;
  setSavingSettings: (conversationId: string, saving: boolean) => void;
  applyContextUsage: (conversationId: string, usage: CloudContextUsage) => void;
  /** The computer `deviceId` of the server `serverId` takes remote control now as `remoteControl` says, for each of its conversations. */
  applyRemoteControl: (deviceId: string, remoteControl: NonNullable<CloudConversationState['remoteControl']>, serverId: string | undefined) => void;
  setSend: (localId: string, send: CloudSendState | null) => void;
  /** What the main process keeps of new tasks: every send with a record, and every offer, takes the place of the earlier ones. */
  setTaskRecords: (sends: Record<string, CloudSendState>, offers: Record<string, LocalOffer>) => void;
  setOffer: (localId: string, offer: LocalOffer | null) => void;
  /** What the main process keeps of later messages and other requests. The messages the server has accepted stay. */
  setMessageRecords: (messages: Record<string, CloudMessage[]>, asking: Record<string, CloudRequest[]>) => void;
  /** The server has the message, and the conversation shows it from here until its own copy has it. */
  acceptMessage: (localId: string, message: CloudMessage) => void;
  setCopy: (cloudId: string, copy: CloudCopy) => void;
  /** The conversation shows these messages itself, or shows them no more. */
  dropMessages: (localId: string, messageIds: ReadonlySet<string>) => void;
  addWriteBackTurn: (localId: string, turn: CloudWriteBackTurn) => void;
  /** The conversation `localId` shows these write-backs: those of the deleted conversation an undo brought back as it. */
  setWriteBackTurns: (localId: string, turns: CloudWriteBackTurn[]) => void;
  setNeedsFolder: (localId: string, needsFolder: boolean) => void;
  setResultFiles: (localId: string, files: CloudResultFile[]) => void;
  setCloudFolders: (folders: CloudFolderSummary[]) => void;
}

type CloudTaskStore = CloudTaskState & CloudTaskActions;

/**
 * True from the moment an older record's links wait for the paired server until they are made.
 * While it holds, and for good when the paired server could not be read, nothing is written: the
 * record on disk stays as it was, and the next start reads it again.
 */
let recordWritesHeld = false;

const recordStorage: StateStorage = {
  getItem: (name) => localStorage.getItem(name),
  setItem: (name, value) => {
    if (!recordWritesHeld) localStorage.setItem(name, value);
  },
  removeItem: (name) => localStorage.removeItem(name),
};

export const useCloudTaskStore = create<CloudTaskStore>()(
  persist(
    (set, get) => ({
      links: {},
      writeBackTurns: {},
      uploadRequests: {},
      runHistory: {},
      conversations: {},
      goals: {},
      settings: {},
      teams: {},
      savingSettings: {},
      contextUsage: {},
      sends: {},
      offers: {},
      messages: {},
      asking: {},
      copies: {},
      needsFolder: {},
      resultFiles: {},
      deletedHere: {},
      cloudFolders: [],

      link: (localId, cloudId, serverId) => set((state) => ({ links: { ...state.links, [localId]: { cloudId, serverId } } })),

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

      setConversations: (items, snapshot, events = [], dataEpoch) => set((state) => {
        const next: Record<string, CloudConversationState> = {};
        const serverId = snapshot?.server?.serverId;
        const goals: Record<string, CloudGoal> = {};
        const settings: Record<string, CloudTaskSettings> = {};
        const contextUsage: Record<string, CloudContextUsage> = {};
        for (const item of items) {
          next[item.id] = listedConversation(item, snapshot, dataEpoch);
          if (item.goal) goals[item.id] = item.goal;
          const listed = listedSettings(item);
          if (listed) settings[item.id] = listed;
          if (item.contextUsage) contextUsage[item.id] = item.contextUsage;
        }
        // Publish only the final state so an older list cannot reopen a dialog or lose an in-flight answer.
        for (const event of events) {
          if ('goal' in event) {
            if (event.goal) goals[event.conversationId] = event.goal;
            else delete goals[event.conversationId];
            continue;
          }
          if ('settings' in event) {
            settings[event.conversationId] = event.settings;
            continue;
          }
          if ('usage' in event) {
            contextUsage[event.conversationId] = event.usage;
            continue;
          }
          next[event.conversationId] = applyEvent(next[event.conversationId], event, serverId);
        }
        const runHistory = { ...state.runHistory };
        for (const item of Object.values(next)) {
          observeRun(runHistory, item, dataEpoch);
          preserveResponse(state.conversations[item.id], item);
        }
        const server = snapshot?.server;
        const listedUnder = server && dataEpoch !== undefined ? { serverId: server.serverId, deviceId: server.deviceId, dataEpoch } : undefined;
        return { conversations: next, goals, settings, contextUsage, runHistory, deletedHere: {}, listedUnder };
      }),

      setConversationMetadata: (entry, snapshot, latest, dataEpoch) => set((state) => {
        const previous = state.conversations[entry.id];
        if (!previous || previous.serverId !== snapshot.server?.serverId) return state;
        const listed = listedConversation(entry, snapshot, dataEpoch);
        const item = latest ? applyEvent(listed, latest) : listed;
        preserveResponse(previous, item);
        const runHistory = { ...state.runHistory };
        observeRun(runHistory, item, dataEpoch, !!latest);
        // What is known already is as new as this list, or newer: each change comes as an event.
        const settings = state.settings[entry.id] ?? listedSettings(entry);
        const contextUsage = state.contextUsage[entry.id] ?? entry.contextUsage;
        return {
          conversations: { ...state.conversations, [entry.id]: item }, runHistory,
          ...(contextUsage && { contextUsage: { ...state.contextUsage, [entry.id]: contextUsage } }),
          ...(settings && { settings: { ...state.settings, [entry.id]: settings } }),
        };
      }),

      forgetConversation: (cloudId, options) => set((state) => {
        const conversations = { ...state.conversations };
        const runHistory = { ...state.runHistory };
        delete runHistory[cloudId];
        const goals = { ...state.goals };
        delete conversations[cloudId];
        delete goals[cloudId];
        const settings = { ...state.settings };
        delete settings[cloudId];
        const contextUsage = { ...state.contextUsage };
        delete contextUsage[cloudId];
        const copies = { ...state.copies };
        delete copies[cloudId];
        return { conversations, goals, settings, contextUsage, runHistory, copies, deletedHere: options?.deletedHere ? { ...state.deletedHere, [cloudId]: true } : state.deletedHere };
      }),

      forgetLocal: (localId) => set((state) => {
        const without = <T>(record: Record<string, T>) => {
          if (!(localId in record)) return record;
          const next = { ...record };
          delete next[localId];
          return next;
        };
        return {
          links: without(state.links), writeBackTurns: without(state.writeBackTurns),
          needsFolder: without(state.needsFolder), resultFiles: without(state.resultFiles),
          sends: without(state.sends), offers: without(state.offers), uploadRequests: without(state.uploadRequests), messages: without(state.messages),
        };
      }),

      applyGoal: (conversationId, goal) => set((state) => {
        const goals = { ...state.goals };
        if (goal) goals[conversationId] = goal;
        else delete goals[conversationId];
        return { goals };
      }),

      applySettings: (conversationId, settings) => set((state) => ({ settings: { ...state.settings, [conversationId]: settings } })),

      applyContextUsage: (conversationId, usage) => set((state) => ({ contextUsage: { ...state.contextUsage, [conversationId]: usage } })),

      setSavingSettings: (conversationId, saving) => set((state) => {
        const savingSettings = { ...state.savingSettings };
        if (saving) savingSettings[conversationId] = true;
        else delete savingSettings[conversationId];
        return { savingSettings };
      }),

      applyRemoteControl: (deviceId, remoteControl, serverId) => set(({ conversations }) => {
        const changed = Object.values(conversations)
          .filter((item) => item.deviceId === deviceId && item.serverId === serverId && item.remoteControl !== remoteControl);
        if (!changed.length) return {};
        return { conversations: { ...conversations, ...Object.fromEntries(changed.map((item) => [item.id, { ...item, remoteControl }])) } };
      }),

      applyRunState: (event, serverId) => set((state) => {
        const item = applyEvent(state.conversations[event.conversationId], event, serverId);
        const runHistory = { ...state.runHistory };
        observeRun(runHistory, item, state.listedUnder?.serverId === item.serverId ? state.listedUnder?.dataEpoch : undefined, true);
        return { conversations: { ...state.conversations, [item.id]: item }, runHistory };
      }),

      markRunRead: (cloudId) => set((state) => {
        if (!state.runHistory[cloudId]?.unread) return state;
        const runHistory = { ...state.runHistory };
        delete runHistory[cloudId];
        return { runHistory };
      }),

      // The server can publish the next wait before the reply to this one arrives.
      setPendingResponse: (item, response) => {
        const { conversations } = get();
        const current = conversations[item.id];
        if (!sameWait(current, item) || (item.listRevision !== undefined && current.listRevision !== item.listRevision)
          || (response === 'busy' ? current.pendingResponse !== undefined : current.pendingResponse !== 'busy')) return false;
        set({ conversations: { ...conversations, [item.id]: { ...current, pendingResponse: response } } });
        return true;
      },

      setSend: (localId, send) => set((state) => {
        const next = { ...state.sends };
        if (send === null) delete next[localId];
        else next[localId] = send;
        return { sends: next };
      }),
      setTaskRecords: (sends, offers) => set((state) => ({
        offers,
        sends: { ...Object.fromEntries(Object.entries(state.sends).filter(([, send]) => send.opId === undefined)), ...sends },
      })),
      setOffer: (localId, offer) => set((state) => {
        const next = { ...state.offers };
        if (offer === null) delete next[localId];
        else next[localId] = offer;
        return { offers: next };
      }),
      setMessageRecords: (records, asking) => set((state) => {
        const messages = { ...records };
        for (const [localId, before] of Object.entries(state.messages)) {
          const accepted = before.filter((message) => message.state === 'accepted');
          if (!accepted.length) continue;
          const ids = new Set(accepted.map(({ messageId }) => messageId));
          messages[localId] = [...accepted, ...(records[localId] ?? []).filter(({ messageId }) => !ids.has(messageId))];
        }
        return { messages, asking };
      }),
      acceptMessage: (localId, message) => set((state) => ({
        messages: {
          ...state.messages,
          [localId]: [...(state.messages[localId] ?? []).filter(({ messageId }) => messageId !== message.messageId), message]
            .sort((a, b) => Number(a.state !== 'accepted') - Number(b.state !== 'accepted')),
        },
      })),
      setCopy: (cloudId, copy) => set((state) => ({ copies: { ...state.copies, [cloudId]: copy } })),
      dropMessages: (localId, messageIds) => set((state) => {
        const before = state.messages[localId];
        const left = before?.filter(({ messageId }) => !messageIds.has(messageId));
        if (!before || left!.length === before.length) return state;
        const messages = { ...state.messages };
        if (left!.length) messages[localId] = left!;
        else delete messages[localId];
        return { messages };
      }),

      addWriteBackTurn: (localId, turn) => set((state) => ({
        writeBackTurns: { ...state.writeBackTurns, [localId]: [...(state.writeBackTurns[localId] ?? []), turn] },
      })),

      setWriteBackTurns: (localId, turns) => set((state) => ({ writeBackTurns: { ...state.writeBackTurns, [localId]: turns } })),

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
      // v2: an upload request may carry `goalObjective`; a v1 blob is read as it is.
      // v3: a link names the server that holds its cloud task.
      // v4: keep unfinished runs and unread ends through a restart.
      // v6: a write-back may name its run and its folder; a v5 record is read as it is.
      // v7: the main process keeps later messages that are on their way (`followUps` goes).
      version: 7,
      storage: createJSONStorage(() => recordStorage),
      migrate: async (persisted, version) => {
        let state = persisted as Pick<CloudTaskState, 'links' | 'writeBackTurns' | 'uploadRequests' | 'runHistory'> & { followUps?: unknown };
        if (version < 3) {
          // Before version 3 a link named the cloud task alone: it is a task of the server this
          // computer is paired with now, and without a paired server it names a task no more. A
          // link that names its server (an older build wrote a version 3 record back under its
          // own version) stays as it is. The record on disk is kept until the links are made.
          const stored = (persisted as { links?: Record<string, string | CloudTaskLink> }).links ?? {};
          const links: Record<string, CloudTaskLink> = {};
          const named: Array<[string, string]> = [];
          for (const [localId, link] of Object.entries(stored)) {
            if (typeof link === 'string') named.push([localId, link]);
            else links[localId] = link;
          }
          if (named.length > 0) {
            recordWritesHeld = true;
            const { loadPairedServer } = await import('@/core/cloud/bridge');
            const server = await loadPairedServer();
            if (server) for (const [localId, cloudId] of named) links[localId] = { cloudId, serverId: server.serverId };
            recordWritesHeld = false;
          }
          state = { ...state, links };
        }
        if (version < 4) state = { ...state, runHistory: state.runHistory ?? {} };
        if (version < 7) {
          state = { ...state };
          delete state.followUps;
        }
        return state as CloudTaskStore;
      },
      // A record that could not be read (the paired server its links need was not answered) is
      // reported; `recordWritesHeld` keeps it on disk for the next start.
      onRehydrateStorage: () => (_state, error) => {
        if (error) console.error('[cloud] The record abu-cloud-tasks could not be read:', error);
      },
      partialize: (state) => ({
        links: state.links, writeBackTurns: state.writeBackTurns, uploadRequests: state.uploadRequests, runHistory: state.runHistory,
      }),
    },
  ),
);

/**
 * The server's id of the cloud task the conversation `localId` shows on the server `serverId`;
 * undefined for a conversation that shows none there, and while no server is paired.
 */
export function linkedCloudId(links: Record<string, CloudTaskLink>, localId: string, serverId: string | undefined): string | undefined {
  const link = links[localId];
  return link !== undefined && link.serverId === serverId ? link.cloudId : undefined;
}

/** The local conversation that shows the conversation `cloudId` of the server `serverId`, if this computer has one. */
export function localIdForCloud(links: Record<string, CloudTaskLink>, cloudId: string, serverId: string | undefined): string | undefined {
  for (const [localId, link] of Object.entries(links)) if (link.cloudId === cloudId && link.serverId === serverId) return localId;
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
    store.addWriteBackTurn(localId, {
      loopId: result.loopId, asideNames: result.asideNames, keptFiles, excluded: result.excluded, root: result.root,
      ...(result.runId !== undefined && { runId: result.runId }),
    });
  }
}
