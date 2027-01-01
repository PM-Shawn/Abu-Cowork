import { expect, it } from 'vitest';
import { readMemoryEntry, updateFields } from './memoryEntry';
import { privateFilename, privateContent, memoryHash } from './privateMemory';
import { oldDefault, parseMemoryFile, toMemoryFilename, updateMemoryHeader, type MemoryType } from './types';

it('changes the parsed privacy field with a non-breaking space before its colon', () => {
  const raw = '---\r\nname: title\r\nprivate\u00a0: no\r\n---\r\n\r\nprivate: no\r\n';
  const parsed = parseMemoryFile(raw);
  if (!parsed) throw new Error('Missing fixture');
  const changed = updateMemoryHeader(raw, parsed, { private: true });
  expect(parseMemoryFile(changed)).toMatchObject({ fields: { private: 'true' }, content: 'private: no' });
});

it('identifies the old default description before editing an indented body', () => {
  const body = '  73000' + 'a'.repeat(100);
  const parsed = parseMemoryFile('---\nname: title\ndescription: ' + body.slice(0, 80) + '\n---\n\n' + body + '\n');
  if (!parsed) throw new Error('Missing fixture');
  expect(oldDefault(parsed.fields.description, parsed.content, 80)).toBe(true);
});

it('rejects traversal in the type before generating a memory filename', () => {
  expect(() => toMemoryFilename('../user' as MemoryType, 'example')).toThrow('Invalid memory type');
});

it('reads past a legacy separator to the complete writer suffix', async () => {
  const raw = '---\nname: title\ndescription: line\n---\ncontinued\ntype: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: yes\n---\n\nsecret';
  expect(await readMemoryEntry(async () => raw)).toMatchObject({ status: 'present', isPrivate: true, content: 'secret' });
});

it('keeps a private header when its body quotes a public writer suffix', async () => {
  const body = 'type: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: no\n---\n\nsecret';
  const raw = '---\nname: title\ndescription: line\nprivate: yes\n---\n\n' + body;
  expect(await readMemoryEntry(async () => raw)).toMatchObject({ status: 'present', isPrivate: true, content: body });
});

it.each(['', 'description: line\n'])('keeps the private boundary when a public example follows immediately %#', async description => {
  const body = 'more\ntype: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: no\n---\n\nbody';
  const raw = '---\nname: title\n' + description + 'private: yes\n---\n' + body;
  const entry = await readMemoryEntry(async () => raw);
  expect(entry).toMatchObject({ status: 'present', isPrivate: true, content: body });
  if (entry.status !== 'present') throw new Error('Missing fixture');
  expect(updateFields(entry, { private: 'true' })).toBe(raw.replace('private: yes', 'private: true'));
});

it('protects both old default lengths before trimming leading body spaces', async () => {
  const body = '  73000' + 'a'.repeat(100);
  const raw = '---\nname: ' + body.slice(0, 40) + '\ndescription: ' + body.slice(0, 80) + '\nprivate: true\n---\n\n' + body + '\n';
  const entry = await readMemoryEntry(async () => raw);
  if (entry.status !== 'present') throw new Error('Missing fixture');
  expect(privateContent(entry)).toBe('---\nname: Private memory\ndescription: Private details available on explicit request.\nprivate: true\n---\n\n' + body + '\n');
});

it('uses only the filename for a missing or invalid creation time', () => {
  for (const created of [undefined, 'invalid', '0', '-1', '1.5', '0x10', 'Infinity']) {
    expect(privateFilename('test.md', created)).toBe('private_' + memoryHash('test.md').slice(0, 32) + '.md');
  }
});

it('recognizes the first line and flattened defaults and preserves custom fields', async () => {
  const content = 'three\nlines\nlong';
  const entry = await readMemoryEntry(async () =>
    '---\nname: three\ndescription: three lines long\nprivate: 1\nextra: keep\n---\n' + content);
  if (entry.status !== 'present') throw new Error('Missing fixture');
  expect(privateContent(entry)).toBe('---\nname: Private memory\ndescription: Private details available on explicit request.\nprivate: 1\nextra: keep\n---\n' + content);
});

it('distinguishes missing files, failed reads, invalid headers and readable memories', async () => {
  for (const [code, status] of [['ENOENT', 'missing'], ['EACCES', 'unreadable']]) {
    expect(await readMemoryEntry(async () => { throw Object.assign(new Error(), { code }); })).toMatchObject({ status });
  }
  for (const fields of ['private: true', 'name: hello\nprivate: maybe', 'name: hello\nprivate:']) {
    expect(await readMemoryEntry(async () => `---\n${fields}\n---\ntext`)).toMatchObject({ status: 'invalid' });
  }
  expect(await readMemoryEntry(async () => '---\nname: old\n---\ntext')).toMatchObject({ status: 'present' });
});

it.each([
  [' true ', true], [' YES ', true], ['1', true], ['FaLsE', false], [' nO ', false], ['0', false],
] as const)('reads private: %s', async (value, isPrivate) => {
  expect(await readMemoryEntry(async () => `---\nname: Note\nprivate: ${value}\n---\nbody`))
    .toMatchObject({ status: 'present', isPrivate });
});

it('requires the closing delimiter and preserves long literal values', async () => {
  const name = 'Notes: #1 ' + 'a'.repeat(1500);
  const description = 'Notes: [x], !y ' + 'b'.repeat(1500);
  const header = `---\nname: ${name}\ndescription: ${description}\n${'note: more\n'.repeat(31)}private: true\n`;
  expect(await readMemoryEntry(async () => header + 'body')).toEqual({ status: 'invalid' });
  expect(await readMemoryEntry(async () => header + '---\nprivate: false')).toMatchObject({
    status: 'present', fields: { name, description }, isPrivate: true,
  });
});
