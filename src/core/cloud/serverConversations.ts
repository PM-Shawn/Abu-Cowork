import { isConnectionLoss } from './bridge';
import { cloudConnection } from './connection';
import { deleteCopyOfDeleted, giveWayToComputer, type CopyOfServerConversation } from './conversationDeletion';
import { joinServerConversation, showServerConversation } from './handoff';
import { localConversationId } from './handoffStore';
import type { AutomationSession } from './scheduleLocation';
import { forgetServerConversations, leaveCloud, readServerStarted, saveServerStarted, type ServerStartedRecord } from './serverStartedRecord';

export { forgetServerConversations };

let queue: Promise<unknown> = Promise.resolve();

/**
 * Shows on this computer every conversation in the cloud that it did not send there, the ones that
 * ran while this computer was closed included: the runs of cloud scheduled tasks and cloud
 * listeners, whether the task or the listener still exists or not, and what other computers have
 * in the cloud. One showing runs at a time; a later request waits for the one under way. A
 * conversation is read again once the server's `contentRevision` of it differs from the one this
 * computer read, or once the server's `dataEpoch` changed (a restored backup); the new lines of a
 * conversation that changes while this computer is connected arrive with `conversation.lines`. A
 * conversation counts as read only once its copy and its index entry are in place. The copy of one
 * the server deleted or no longer holds is deleted here (`deleteCopyOfDeleted`), and the copy of
 * one that went to another computer gives way to what that computer syncs (`giveWayToComputer`);
 * a copy that stays is tried again by the next showing.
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
  // A conversation names the computer that gave it to the cloud as its origin; one the server
  // started names none. This computer may have one of another computer under an id of its own.
  const inCloud = items.filter((item) => item.location === 'cloud');
  const started = inCloud.filter((item) => item.origin?.deviceId !== server.deviceId && localConversationId(item.id, server.serverId) === item.id);
  const listed = new Set(started.map((item) => item.id));
  const ownElsewhere = new Set(inCloud.map((item) => item.id).filter((id) => !listed.has(id)));
  // A conversation deleted on the server, or one it no longer holds, goes from this computer with
  // its copy, and the copy of one that went to another computer gives way to it. One this computer
  // took stays here, no longer the server's cloud task. One this computer has given to the cloud
  // since is its own cloud task.
  const held = new Map(items.map((item) => [item.id, item]));
  const deleted = new Set(deletedIds);
  type Leaving = (copy: CopyOfServerConversation) => Promise<boolean>;
  const removing = new Map<string, Leaving>();
  for (const [id, read] of Object.entries(before?.conversations ?? {})) {
    if (listed.has(id) || ownElsewhere.has(id) || read.hidden) continue;
    const item = held.get(id);
    if (deleted.has(id) || !item) removing.set(id, (copy) => deleteCopyOfDeleted(copy));
    else if (item.locationCurrent && item.deviceId && item.deviceId !== server.deviceId) removing.set(id, giveWayToComputer);
    else leaveCloud(id, server.serverId);
  }
  // Under another `dataEpoch` (a restored backup) every conversation is read again; one joined
  // here stays listed meanwhile, so unpairing still finds it when its reading fails. A copy to
  // remove stays listed until it is removed, so a removal that fails is made again.
  const sameData = before?.dataEpoch === dataEpoch;
  const record: ServerStartedRecord = { dataEpoch, conversations: {} };
  for (const [id, read] of Object.entries(before?.conversations ?? {})) {
    if (removing.has(id)) record.conversations[id] = read;
    else if (!listed.has(id)) continue;
    else if (sameData) record.conversations[id] = read;
    else if (!read.hidden) record.conversations[id] = {};
  }
  saveServerStarted(server, record);
  // A conversation that fails leaves the others to be shown; its failure is reported once they
  // are, before a lost connection, which only says the rest waits for the next connection.
  const failures: unknown[] = [];
  let lost: unknown;
  for (const [id, leave] of removing) {
    const copy = { localId: id, cloudId: id, serverId: server.serverId, deviceId: server.deviceId, dataEpoch };
    const removed = await leave(copy).then(undefined, (error: unknown) => {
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
      if (isConnectionLoss(error)) lost = error;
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
  if (failures.length > 1) throw new AggregateError(failures, 'Some conversations in the cloud could not be shown');
  if (lost !== undefined) throw lost;
}
