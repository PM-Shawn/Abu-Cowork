import { beforeEach, describe, expect, it } from 'vitest';
import type { CloudConversationState } from '@/stores/cloudTaskStore';
import type { PlaceRecords } from './conversationDeletion';
import { placeOfRun } from './ranIn';

describe('where a message may have run', () => {
  let records: PlaceRecords;
  const listed = (id: string, more: Partial<CloudConversationState> = {}): CloudConversationState =>
    ({ id, title: id, location: 'cloud', status: 'finished', updatedAt: 1, serverId: 'office', ...more });

  beforeEach(() => {
    records = {
      snapshot: { status: 'connected', dataEpoch: 'data-1', server: { serverId: 'office', deviceId: 'desktop' } },
      index: { notes: { readOnly: false } },
      handoff: { conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {} },
      cloudTasks: { links: {}, sends: {}, uploadRequests: {}, conversations: {}, copies: {}, deletions: {} },
    } as PlaceRecords;
  });

  it('is its own conversation, by either id', () => {
    records.cloudTasks.links.notes = { cloudId: 'cloud-notes', serverId: 'office' };
    for (const id of [undefined, 'notes', 'cloud-notes']) expect(placeOfRun('notes', id, records)).toEqual({ where: 'here' });
  });

  it('is a conversation in the cloud, which opens here by the copy or straight from the server', () => {
    records.cloudTasks.conversations['cloud-other'] = listed('cloud-other');
    expect(placeOfRun('notes', 'cloud-other', records)).toEqual({ where: 'cloud', opens: 'cloud-other' });
    records.cloudTasks.links.copy = { cloudId: 'cloud-other', serverId: 'office' };
    records.index.copy = { readOnly: true };
    expect(placeOfRun('notes', 'cloud-other', records)).toEqual({ where: 'cloud', opens: 'copy' });
  });

  it('cannot be opened from the server while that is offline', () => {
    records.cloudTasks.conversations['cloud-other'] = listed('cloud-other');
    records.snapshot.status = 'offline';
    expect(placeOfRun('notes', 'cloud-other', records)).toEqual({ where: 'cloud' });
  });

  it('is another conversation of a computer', () => {
    records.index.second = { readOnly: false };
    expect(placeOfRun('notes', 'second', records)).toEqual({ where: 'elsewhere', opens: 'second' });
    records.cloudTasks.conversations['at-home'] = listed('at-home', { location: 'device', deviceId: 'laptop' });
    expect(placeOfRun('notes', 'at-home', records)).toEqual({ where: 'elsewhere', opens: 'at-home' });
  });

  it('names no conversation that is gone or belongs to another server', () => {
    records.cloudTasks.conversations.foreign = listed('foreign', { serverId: 'home' });
    for (const id of ['deleted', 'foreign']) expect(placeOfRun('notes', id, records)).toEqual({ where: 'here' });
  });
});
