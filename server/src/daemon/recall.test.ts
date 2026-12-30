import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { conversationDirectory } from './runState';
import { readConversation, recallConversations } from './recall';

it('reads the segments of a listed conversation and of no other', () => {
  const { store, dispose } = testStore();
  try {
    const insert = store.db.prepare(`INSERT INTO conversations
      (id,title,location,status,created_at,updated_at,deleted_at) VALUES (?,?,'cloud','finished',0,1,?)`);
    const save = (directory: string) => {
      const dir = conversationDirectory(store.dataDir, directory);
      mkdirSync(dir, { recursive: true });
      const messages = [
        { role: 'user', id: 'u', content: 'x'.repeat(1600), timestamp: 1 },
        { role: 'assistant', id: 'a', content: 'The rent is due on Friday.', timestamp: 2 },
      ];
      writeFileSync(join(dir, 'messages.jsonl'), messages.map(message => JSON.stringify(message) + '\n').join(''));
    };
    insert.run('kept', 'Rent', null);
    insert.run('deleted', 'Rent', 5);
    insert.run('empty', '', null);
    for (const directory of ['kept', 'deleted', 'unlisted']) save(directory);
    expect(readConversation(store, 'kept', 1)).toEqual({ title: 'Rent', total: 3, segments: [
      { role: 'user', text: 'x'.repeat(100), part: 1, rest: 0 },
      { role: 'assistant', text: 'The rent is due on Friday.', part: 0, rest: 0 },
    ] });
    expect(readConversation(store, 'kept', 3)).toEqual({ title: 'Rent', total: 3, segments: [] });
    expect(readConversation(store, 'empty', 0)).toEqual({ title: '', total: 0, segments: [] });
    for (const id of ['deleted', 'unlisted', '../conversations/kept']) expect(readConversation(store, id, 0)).toBeNull();
  } finally { dispose(); }
});

it('limits live title matches by recency and exposes only conversation metadata', () => {
  const { store, dispose } = testStore();
  try {
    const insert = store.db.prepare(`INSERT INTO conversations
      (id,title,location,status,created_at,updated_at,deleted_at) VALUES (?,?,'cloud','finished',0,?,?)`);
    for (const [i, title] of ['Older', 'Report A', 'Report B', 'Report short', 'Report deleted'].entries()) {
      const id = 'c' + i;
      insert.run(id, title, i, i === 4 ? 5 : null);
      const dir = conversationDirectory(store.dataDir, id);
      mkdirSync(dir, { recursive: true });
      const messages = ['user', 'assistant'].slice(0, i === 3 ? 1 : 2);
      writeFileSync(join(dir, 'messages.jsonl'), messages.map(role =>
        JSON.stringify({ role, id: role, content: 'private', timestamp: 1 }) + '\n').join(''));
    }
    expect(recallConversations(store, ['report'], 1)).toEqual([{ id: 'c2', title: 'Report B', updatedAt: 2, messageCount: 2 }]);
    expect(recallConversations(store, ['report'], 10).map(c => c.title)).toEqual(['Report B', 'Report A']);
    expect(recallConversations(store, [], 10)).toHaveLength(3);
  } finally { dispose(); }
});
