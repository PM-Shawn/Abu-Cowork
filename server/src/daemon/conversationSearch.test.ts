import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { removeFromSearch, searchConversations } from './conversationSearch';
import { conversationDirectory } from './runState';

let fixture: ReturnType<typeof testStore>;

beforeEach(() => { fixture = testStore(); });
afterEach(() => { fixture.dispose(); });

function line(role: string, content: unknown, id: string, more: Record<string, unknown> = {}): string {
  return JSON.stringify({ id, role, content, timestamp: 1, ...more }) + '\n';
}

function addConversation(id: string, title: string | null, updatedAt: number, ...lines: string[]): string {
  fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, status, created_at, updated_at)
    VALUES (?, ?, 'cloud', 'finished', 0, ?)`).run(id, title, updatedAt);
  const directory = conversationDirectory(fixture.store.dataDir, id);
  mkdirSync(directory, { recursive: true });
  const ledger = join(directory, 'messages.jsonl');
  writeFileSync(ledger, lines.join(''));
  return ledger;
}

const search = (phrases: string[], limit = 10, exclude = 'asking') => searchConversations(fixture.store, phrases, limit, exclude);
const ids = async (...args: Parameters<typeof search>) => (await search(...args)).map((hit) => hit.id);

describe('searchConversations', () => {
  it('finds a conversation by what was said in it and shows that part', async () => {
    addConversation('quote', 'Supplier', 5, line('user', 'What did we agree on?', 'u'), line('assistant', 'The agreed price is 4200 per unit.', 'a'));
    addConversation('other', 'Weather', 6, line('user', 'Will it rain?', 'u'));
    const hits = await search(['agreed price']);
    expect(hits).toEqual([{ id: 'quote', title: 'Supplier', updatedAt: 5, snippet: expect.stringContaining('agreed price is 4200') }]);
  });

  it('finds a two-character Chinese word, latest conversation first', async () => {
    addConversation('old', '甲', 1, line('user', '合同的报价是多少', 'u'));
    addConversation('new', '乙', 2, line('user', '再看一次报价', 'u'));
    expect(await ids(['报价'])).toEqual(['new', 'old']);
    expect(await search(['报价'], 1)).toEqual([{ id: 'new', title: '乙', updatedAt: 2, snippet: 'user: 再看一次\u0002报价\u0003' }]);
  });

  it('finds a conversation by its title, also after the title changed', async () => {
    addConversation('trip', 'Holiday in Norway', 1, line('user', 'Plan it', 'u'));
    expect(await ids(['Norway'])).toEqual(['trip']);
    fixture.store.db.prepare("UPDATE conversations SET title = 'Holiday in Iceland' WHERE id = 'trip'").run();
    expect(await ids(['Norway'])).toEqual([]);
    expect(await ids(['Iceland'])).toEqual(['trip']);
  });

  it('finds what was said after an earlier search', async () => {
    const ledger = addConversation('live', 'Live', 1, line('user', 'First question', 'u'));
    expect(await ids(['budget figure'])).toEqual([]);
    appendFileSync(ledger, line('assistant', 'The budget figure is ready.', 'a'));
    expect(await ids(['budget figure'])).toEqual(['live']);
  });

  it('leaves out system notes, the conversation that asks and deleted conversations', async () => {
    addConversation('asking', 'Asking', 3, line('user', 'the invoice number', 'u'));
    addConversation('noted', 'Noted', 2, line('user', 'the invoice number', 'u', { isSystem: true }));
    addConversation('gone', 'Gone', 1, line('user', 'the invoice number', 'u'));
    expect(await ids(['invoice number'])).toEqual(['gone']);
    fixture.store.db.prepare("UPDATE conversations SET deleted_at = 9 WHERE id = 'gone'").run();
    expect(await ids(['invoice number'])).toEqual([]);
  });

  it('lists each conversation once, whole query first, up to the limit', async () => {
    addConversation('both', 'Both', 1, line('user', 'red apple', 'u'));
    addConversation('apple', 'Apple', 2, line('user', 'green apple', 'u'));
    addConversation('red', 'Red', 3, line('user', 'red pear', 'u'));
    expect(await ids(['red apple', 'red', 'apple'])).toEqual(['both', 'red', 'apple']);
    expect(await ids(['red apple', 'red', 'apple'], 2)).toEqual(['both', 'red']);
  });

  it('takes quotes, percent signs and underscores as they are written', async () => {
    addConversation('quoted', 'Quoted', 1, line('user', 'He said "ship it" today', 'u'));
    addConversation('plain', 'Plain', 2, line('user', 'A5 and 5B', 'u'));
    expect(await ids(['"ship it"'])).toEqual(['quoted']);
    expect(await ids(['5%'])).toEqual([]);
    expect(await ids(['5_'])).toEqual([]);
  });
});

describe('removeFromSearch', () => {
  it('leaves none of a deleted conversation in the index file', async () => {
    addConversation('secret', 'Secret', 1, line('user', 'zebracrossing', 'u'));
    expect(await ids(['zebracrossing'])).toEqual(['secret']);
    const index = join(fixture.store.dataDir, 'conversation-search.db');
    expect(readFileSync(index).includes('zebracrossing')).toBe(true);
    rmSync(conversationDirectory(fixture.store.dataDir, 'secret'), { recursive: true });
    removeFromSearch(fixture.store.dataDir, 'secret');
    expect(readFileSync(index).includes('zebracrossing')).toBe(false);
  });

  it('makes no index where none was built', () => {
    removeFromSearch(fixture.store.dataDir, 'secret');
    expect(() => readFileSync(join(fixture.store.dataDir, 'conversation-search.db'))).toThrow('ENOENT');
  });
});
