import { buffer } from 'node:stream/consumers';
import { Pack, Parser } from 'tar';
import { expect, it } from 'vitest';
import { tarMember } from './format';

it('round-trips a long Unicode path and a size above eight GiB through tar extended headers', async () => {
  const path = 'workspaces/project/' + '档案/'.repeat(64) + 'archive.bin';
  const block = Buffer.alloc(2 ** 20);
  const count = 8192;
  const size = block.length * count + 1;
  function* source() {
    for (let i = 0; i < count; i++) yield block;
    yield Buffer.from([1]);
  }
  let length = 0;
  const seen: string[] = [];
  const parser = new Parser({ strict: true });
  let ended = false;
  const read = (bytes: Uint8Array) => {
    parser.push(bytes);
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.type === 'entry') {
        seen.push(event.entry.path);
        expect(event.entry.size).toBe(size);
      } else if (event.type === 'body') length += event.data.length;
      else if (event.type === 'end') ended = true;
    }
  };
  for await (const bytes of tarMember({ path, type: 'File', size, mode: 0o600 }, source())) read(bytes);
  for await (const end of new Pack().end()) read(end);
  expect(ended).toBe(true);
  expect(length).toBe(size);
  expect(seen).toEqual([path]);
});

it.each([[3, 'less'], [5, 'more']])('refuses a file of 4 bytes that yields %i, %s than its header says', async length => {
  const member = tarMember({ path: 'abu.db', type: 'File', size: 4, mode: 0o600 }, [Buffer.alloc(length)]);
  await expect(buffer(member)).rejects.toThrow('Backup member changed size: abu.db');
});
