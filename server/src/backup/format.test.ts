import { once } from 'node:events';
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
  const parser = new Parser({ strict: true, onReadEntry(entry) {
    seen.push(entry.path);
    expect(entry.size).toBe(size);
    entry.on('data', data => { length += data.length; });
    entry.resume();
  } });
  for await (const bytes of tarMember({ path, type: 'File', size, mode: 0o600 }, source())) parser.write(bytes);
  for await (const end of new Pack().end()) parser.write(end);
  const done = once(parser, 'end');
  parser.end();
  await done;
  expect(length).toBe(size);
  expect(seen).toEqual([path]);
});
