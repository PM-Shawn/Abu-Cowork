import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEventLog } from '../link/events';
import { openStore, type Store } from '../store/store';
import { NotifyRouter, type NotifyKind } from './router';

const scratch = path.join(process.cwd(), '.agent');
let store: Store | undefined;
let directory: string | undefined;

afterEach(() => {
  store?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  store = undefined;
  directory = undefined;
});

function setup() {
  directory = mkdtempSync(path.join(scratch, 'notify-'));
  let now = 1_000;
  store = openStore(path.join(directory, 'abu.db'), () => now++);
  store.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c1', 't', 'cloud', 'idle', 0, 0)").run();
  const events = createEventLog(store);
  return { store, events, router: new NotifyRouter(store, () => events) };
}

const KINDS: NotifyKind[] = ['done', 'action', 'failed', 'scheduleDone', 'retrying', 'goalStopped'];

describe('NotifyRouter', () => {
  it('writes one notifications row per kind and sends each as an event to the desktops', () => {
    const { store: db, events, router } = setup();
    const received: unknown[] = [];
    events.listen((event) => received.push(event.payload));
    for (const kind of KINDS) router.notify({ kind, conversationId: 'c1', text: `TEXT_${kind}` });
    const rows = db.db.prepare('SELECT kind, target, state, sent_at FROM notifications ORDER BY rowid').all() as Array<{ kind: string; target: string; state: string; sent_at: number | null }>;
    expect(rows.map((row) => [row.kind, row.target, row.state])).toEqual(KINDS.map((kind) => [kind, 'desktopEvent', 'sent']));
    expect(rows.every((row) => row.sent_at !== null)).toBe(true);
    expect(received).toEqual(KINDS.map((kind) => expect.objectContaining({ conversationId: 'c1', kind, text: `TEXT_${kind}` })));
  });

  it('holds a notification with no words yet and sends it, worded then, when its kind is delivered', () => {
    const { store: db, events, router } = setup();
    const received: unknown[] = [];
    events.listen((event) => received.push(event.payload));
    router.hold({ kind: 'done', conversationId: 'c1', runId: 'r1' });
    router.hold({ kind: 'action', conversationId: 'c1', runId: 'r2' });
    const states = () => db.db.prepare('SELECT kind, state FROM notifications ORDER BY rowid').all();
    expect(states()).toEqual([{ kind: 'done', state: 'pending' }, { kind: 'action', state: 'pending' }]);
    expect(received).toEqual([]);

    router.deliverHeld(['done', 'failed'], (held) => `WORDED_${held.kind}_${held.runId}`);
    router.deliverHeld(['done', 'failed'], () => 'SENT_TWICE');
    expect(states()).toEqual([{ kind: 'done', state: 'sent' }, { kind: 'action', state: 'pending' }]);
    expect(received).toEqual([expect.objectContaining({ conversationId: 'c1', runId: 'r1', kind: 'done', text: 'WORDED_done_r1', createdAt: 1_000 })]);
  });

  it('keeps the notifications of a time no desktop was connected for events.subscribe with since', () => {
    const { events, router } = setup();
    const connectedUntil = events.since(0).at(-1)?.seq ?? 0;
    router.notify({ kind: 'action', conversationId: 'c1', runId: 'r1', text: 'Waiting for your approval: rm -r build' });
    router.notify({ kind: 'done', conversationId: 'c1', text: 'Task finished: Report' });
    expect(events.since(connectedUntil).map((event) => [event.type, (event.payload as { kind: string }).kind])).toEqual([
      ['notification', 'action'], ['notification', 'done'],
    ]);
  });

  it('never reads push registrations', () => {
    const { store: db, router } = setup();
    const prepare = vi.spyOn(db.db, 'prepare');
    for (const kind of KINDS) router.notify({ kind, conversationId: 'c1', text: kind });
    router.notifier(() => 'r1').notify({ kind: 'retrying', conversationId: 'c1', text: 'retrying' });
    expect(prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('push_registrations'))).toEqual([]);
  });
});
