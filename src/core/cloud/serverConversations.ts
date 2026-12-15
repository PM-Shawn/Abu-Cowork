import { isConnectionLoss } from './bridge';
import { cloudConnection } from './connection';
import { confirmDeletionUnderWay, deleteCopyOfDeleted } from './conversationDeletion';
import { isPairChange, joinServerConversation, showServerConversation } from './handoff';
import type { AutomationSession } from './scheduleLocation';
import { forgetServerConversations, leaveCloud, readServerStarted, saveServerStarted, type ServerStartedRecord } from './serverStartedRecord';

export { forgetServerConversations };

/** The connection ended, or this computer was paired with another server, while the conversations were shown. */
export function connectionChanged(error: unknown): boolean {
  return isConnectionLoss(error) || isPairChange(error);
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Shows on this computer every conversation the server started by itself and still keeps in the
 * cloud, the ones that ran while this computer was closed included: the runs of cloud scheduled
 * tasks and cloud listeners, whether the task or the listener still exists or not. One showing runs at a time; a later request waits
 * for the one under way. A conversation is read again once the server's `contentRevision` of it
 * differs from the one this computer read, or once the server's `dataEpoch` changed (a restored
 * backup); the new lines of a conversation that changes while this computer is connected arrive
 * with `conversation.lines`. A conversation counts as read only once its copy and its index entry
 * are in place. The copy of one the server deleted or no longer holds is deleted here
 * (`deleteCopyOfDeleted`); a copy that stays is tried again by the next showing.
 */
export function showServerConversations(session: AutomationSession): Promise<void> {
  const run = queue.then(() => show(session), () => show(session));
  queue = run.then(undefined, () => undefined);
  return run;
}

async function show(session: AutomationSession): Promise<void> {
  const { server } = cloudConnection.getSnapshot();
  const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  if (server?.serverId !== session.serverId || dataEpoch === undefined) return;
  forgetServerConversations(server);
  const before = readServerStarted(server);
  const { items, deletedIds } = await session.call('conversations.list', {});
  // A cloud task sent from a computer names that computer as its origin; the server's own name none.
  const started = items.filter((item) => item.location === 'cloud' && !item.origin);
  const listed = new Set(started.map((item) => item.id));
  // A conversation deleted on the server, or one it no longer holds, goes from this computer with
  // its copy; one moved to a computer stays here, no longer the server's cloud task.
  const held = new Set(items.map((item) => item.id));
  const deleted = new Set(deletedIds);
  const removing: string[] = [];
  for (const [id, read] of Object.entries(before?.conversations ?? {})) {
    if (listed.has(id) || read.hidden) continue;
    if (deleted.has(id) || !held.has(id)) removing.push(id);
    else leaveCloud(id, server.serverId);
  }
  // Under another `dataEpoch` (a restored backup) every conversation is read again; one joined
  // here stays listed meanwhile, so unpairing still finds it when its reading fails. A copy to
  // remove stays listed until it is removed, so a removal that fails is made again.
  const sameData = before?.dataEpoch === dataEpoch;
  const record: ServerStartedRecord = { dataEpoch, conversations: {} };
  for (const [id, read] of Object.entries(before?.conversations ?? {})) {
    if (removing.includes(id)) record.conversations[id] = read;
    else if (!listed.has(id)) continue;
    else if (sameData) record.conversations[id] = read;
    else if (!read.hidden) record.conversations[id] = {};
  }
  saveServerStarted(server, record);
  // A conversation that fails leaves the others to be shown; its failure is reported once they
  // are, before a lost connection, which only says the rest waits for the next connection.
  const failures: unknown[] = [];
  let lost: unknown;
  for (const id of removing) {
    // A delete of this computer under way takes the copy once this list confirms it.
    if (deleted.has(id)) confirmDeletionUnderWay(id, server.serverId);
    const copy = { localId: id, cloudId: id, serverId: server.serverId, deviceId: server.deviceId, dataEpoch };
    const removed = await deleteCopyOfDeleted(copy).then(undefined, (error: unknown) => {
      failures.push(error);
      return false;
    });
    if (!removed) continue;
    delete record.conversations[id];
    saveServerStarted(server, record);
  }
  for (const item of started) {
    const { status, server: current } = cloudConnection.getSnapshot();
    if (status !== 'connected' || current?.serverId !== server.serverId || current.deviceId !== server.deviceId) break;
    const read = record.conversations[item.id];
    if (read?.revision === item.contentRevision) {
      if (!read.hidden) joinServerConversation(item.id, server.serverId);
      continue;
    }
    const joining = () => {
      record.conversations[item.id] = {};
      saveServerStarted(server, record);
    };
    const shown = await showServerConversation(item, joining).then(undefined, (error: unknown) => {
      if (connectionChanged(error)) lost = error;
      else failures.push(error);
      return undefined;
    });
    // Without the connection the others cannot be read either.
    if (lost !== undefined) break;
    // Not read while a move of it to this computer waits, or a copy the server no longer gives
    // stayed here: it stays listed, and the next showing reads or deletes it.
    if (shown === undefined || shown === 'moving' || shown === 'staying') continue;
    if (shown === 'gone') delete record.conversations[item.id];
    else record.conversations[item.id] = { revision: item.contentRevision, ...(shown === 'shown' ? {} : { hidden: true as const }) };
    saveServerStarted(server, record);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Some conversations the server started could not be shown');
  if (lost !== undefined) throw lost;
}
