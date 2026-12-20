import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { conversationDirectory } from './runState';
import { recallConversations } from './recall';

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
    expect(recallConversations(store, ['report'], 1)).toEqual([{ title: 'Report B', updatedAt: 2, messageCount: 2 }]);
    expect(recallConversations(store, ['report'], 10).map(c => c.title)).toEqual(['Report B', 'Report A']);
    expect(recallConversations(store, [], 10)).toHaveLength(3);
  } finally { dispose(); }
});
