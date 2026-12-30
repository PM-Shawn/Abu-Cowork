import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { filesOf, publishServerRelease } from './publish-server-release.mjs';

const SERVER = 'abu-server-1.2.0-linux-x64.tar.zst';
const GUEST = 'debian-12-genericcloud-amd64-20261130-2678.qcow2';
const CURRENT = ['install.sh', 'wsl/abu-task.ps1'];
const POINTERS = ['latest.json.sig', 'latest.json.sshsig', 'latest.json'];

let root: string;
let stored: Map<string, string>;
let writes: string[];
let failOn: string | undefined;
let pagesMayRead: boolean;

const storage = {
  async read(name: string, destination: string) {
    if (!stored.has(name)) return false;
    writeFileSync(destination, stored.get(name)!);
    return true;
  },
  async write(name: string, source: string, { immutable }: { immutable: boolean }) {
    if (immutable && stored.has(name)) throw new Error(`${name} exists`);
    writes.push(name);
    const text = readFileSync(source, 'utf8');
    stored.set(name, name === failOn ? `${text} damaged` : text);
  },
  async remove(name: string) { stored.delete(name); },
  async readableByPages() { return pagesMayRead; },
};

/** Writes the release `version` into a folder; its files say which version made them. */
function release(version: string): string {
  const directory = join(root, version);
  const files: Record<string, { sha256: string }> = {};
  for (const name of [SERVER.replace('1.2.0', version), GUEST, ...CURRENT]) {
    const text = name === GUEST ? 'guest' : `${name} of ${version}`;
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), text);
    files[name] = { sha256: createHash('sha256').update(text).digest('hex') };
  }
  writeFileSync(join(directory, 'latest.json'), JSON.stringify({ version, files }));
  for (const name of POINTERS.slice(0, 2)) writeFileSync(join(directory, name), `${name} of ${version}`);
  return directory;
}

const publish = (directory: string) => publishServerRelease(directory, storage, mkdtempSync(join(root, 'scratch-')));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'abu-server-publish-'));
  stored = new Map();
  writes = [];
  failOn = undefined;
  pagesMayRead = true;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('publishing a server release', () => {
  it('tells the files whose bytes never change from the ones every release replaces', () => {
    const manifest = JSON.parse(readFileSync(join(release('1.2.0'), 'latest.json'), 'utf8'));
    expect(filesOf(manifest)).toEqual({ versioned: [SERVER, GUEST], current: CURRENT });
  });

  it('uploads the versioned files first and the manifest last', async () => {
    await publish(release('1.2.0'));
    expect(writes).toEqual([SERVER, GUEST, ...CURRENT, ...POINTERS]);
    expect(JSON.parse(stored.get('latest.json')!).version).toBe('1.2.0');
  });

  it('keeps what a run before it uploaded, and refuses a versioned file with other contents', async () => {
    const directory = release('1.2.0');
    await publish(directory);
    writes = [];
    await publish(directory);
    expect(writes).toEqual([...CURRENT, ...POINTERS]);

    stored.set(SERVER, 'other bytes');
    writes = [];
    await expect(publish(directory)).rejects.toThrow(`The stored ${SERVER} has other contents`);
    expect(writes).toEqual([]);
  });

  it('writes nothing over a newer release', async () => {
    await publish(release('1.10.0'));
    const before = new Map(stored);
    await expect(publish(release('1.2.0'))).rejects.toThrow('Server release 1.10.0 is newer than 1.2.0');
    expect(stored).toEqual(before);
  });

  it('writes nothing when a file differs from the signed manifest', async () => {
    const directory = release('1.2.0');
    writeFileSync(join(directory, 'install.sh'), 'changed');
    await expect(publish(directory)).rejects.toThrow('install.sh differs from the signed manifest');
    expect(writes).toEqual([]);
  });

  it.each([
    ['a file does not arrive whole', () => { failOn = 'latest.json'; }, 'The stored latest.json differs from the release'],
    ['the app may not read the manifest', () => { pagesMayRead = false; }, 'add a CORS rule'],
  ])('puts the release before it back when %s', async (_, arrange, message) => {
    await publish(release('1.1.0'));
    const before = new Map(stored);
    arrange();
    const next = release('1.2.0');
    const failure = await publish(next).then(() => undefined, (error: Error) => error);
    expect(failure?.message).toContain(message);
    for (const [name, text] of before) if (name !== failOn) expect(stored.get(name), name).toBe(text);
  });

  it('leaves no manifest behind when the first release fails', async () => {
    pagesMayRead = false;
    await expect(publish(release('1.2.0'))).rejects.toThrow('add a CORS rule');
    expect([...stored.keys()]).toEqual([SERVER, GUEST]);
  });

  it('names both failures when the release before it cannot be put back', async () => {
    pagesMayRead = false;
    const failure = await publishServerRelease(release('1.2.0'), {
      ...storage, remove: async () => { throw new Error('denied'); },
    }, mkdtempSync(join(root, 'scratch-'))).then(() => undefined, (error: AggregateError) => error);
    expect(failure?.message).toBe('The server release failed and the previous one could not be put back');
    expect(failure?.errors).toHaveLength(1 + CURRENT.length + POINTERS.length);
  });
});
