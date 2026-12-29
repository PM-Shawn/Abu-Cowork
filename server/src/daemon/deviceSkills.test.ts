import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceSkill } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MethodRouter, type MethodContext } from '../link/session';
import type { TransferRegistry } from '../link/transfers';
import { registerDevice, removeDevices } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { computerOfRun, createDeviceSkills, registerDeviceSkillMethods, type DeviceSkills } from './deviceSkills';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

type Contents = Record<string, string>;

function skill(name: string, files: Contents, source: DeviceSkill['source'] = 'standard'): DeviceSkill {
  return { source, name, files: Object.entries(files).map(([path, text]) => ({
    path, sha256: digest(text), size: Buffer.byteLength(text), executable: path.endsWith('.sh'),
  })) };
}

describe('the skills a computer brings', () => {
  let fixture: ReturnType<typeof testStore>;
  let skills: DeviceSkills;
  let office: string;
  let requested: number;
  /** Takes each offered file as sent: the stream itself is the registry's (`transfers.test.ts`). */
  let confirm: Map<string, (text: string) => void>;
  let transfers: TransferRegistry;

  const pair = (name: string) => registerDevice(fixture.store, {
    publicKey: digest(name), name, type: 'desktop', appVersion: '0.63.0', protocolVersion: 2,
  }).deviceId;
  const root = () => join(fixture.dir.path, 'home', '.abu', 'device-skills');
  const versions = (deviceId: string) => readdirSync(join(root(), deviceId)).filter(name => name !== 'list.json');

  beforeEach(() => {
    fixture = testStore();
    office = pair('Office');
    skills = createDeviceSkills(fixture.store);
    requested = 0;
    confirm = new Map();
    transfers = {
      requireSpace: vi.fn(),
      uploadOffset: () => 0,
      offerUpload: (_device: string, directory: string, file: { path: string }, _request: string, taken: (path: string) => void) => {
        const id = String(requested++);
        confirm.set(id, text => {
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, id), text);
          taken(join(directory, id));
        });
        expect(file.path).toMatch(/^[0-9a-f]{64}$/);
        return id;
      },
    } as unknown as TransferRegistry;
  });
  afterEach(() => fixture.dispose());

  function upload(deviceId: string, text: string, sha256 = digest(text)): void {
    const { transferId } = skills.offer(deviceId, { sha256, size: Buffer.byteLength(text), clientRequestId: 'r' + requested }, transfers);
    confirm.get(transferId)!(text);
  }

  async function send(deviceId: string, list: DeviceSkill[], ...texts: string[]): Promise<void> {
    for (const text of texts) upload(deviceId, text);
    expect(await skills.sync(deviceId, list, transfers)).toEqual([]);
  }

  /** Starts to write a list, and resolves in the step that made its folder, before any file is read. */
  async function beginWriting(deviceId: string, list: DeviceSkill[]): Promise<{ written: Promise<string[]> }> {
    const begun = Promise.withResolvers<void>();
    vi.mocked(transfers.requireSpace).mockImplementationOnce(() => begun.resolve());
    const written = skills.sync(deviceId, list, transfers);
    await begun.promise;
    return { written };
  }

  /** What a run of the computer copies: file texts by path. */
  const readRun = (deviceId: string | undefined) => skills.reading(deviceId, async parts => {
    if (!parts) return undefined;
    const folder = join(fixture.dir.path, ...parts);
    return Object.fromEntries((readdirSync(folder, { recursive: true }) as string[])
      .filter(path => statSync(join(folder, path)).isFile()).map(path => [path, readFileSync(join(folder, path), 'utf8')]));
  });

  it('asks for the contents it lacks and keeps the list it had until they are here', async () => {
    await send(office, [skill('notes', { 'SKILL.md': 'one' })], 'one');
    const next = [skill('notes', { 'SKILL.md': 'two', 'a/run.sh': 'run' })];
    expect((await skills.sync(office, next, transfers)).sort()).toEqual([digest('two'), digest('run')].sort());
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'one' });

    await send(office, next, 'two', 'run');
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'two', 'standard/notes/a/run.sh': 'run' });
    const [version] = versions(office);
    expect(statSync(join(root(), office, version, 'standard/notes/a/run.sh')).mode & 0o111).toBe(0o100);
    expect(statSync(join(root(), office, version, 'standard/notes/SKILL.md')).mode & 0o111).toBe(0);
  });

  it('takes contents it already has from the earlier list', async () => {
    await send(office, [skill('notes', { 'SKILL.md': 'one', 'b.md': 'same' })], 'one', 'same');
    await send(office, [skill('notes', { 'SKILL.md': 'two', 'c.md': 'same' }), skill('more', { 'SKILL.md': 'same' }, 'plugin')], 'two');
    expect(await readRun(office)).toEqual({
      'standard/notes/SKILL.md': 'two', 'standard/notes/c.md': 'same', 'plugin/more/SKILL.md': 'same',
    });
    expect(versions(office)).toHaveLength(1);
  });

  it('leaves an unchanged list where it is and takes an empty one', async () => {
    const list = [skill('notes', { 'SKILL.md': 'one' })];
    await send(office, list, 'one');
    const before = versions(office);
    await send(office, list);
    expect(versions(office)).toEqual(before);
    await send(office, []);
    expect(await readRun(office)).toEqual({});
  });

  it('asks again for a content that is not what its name says', async () => {
    const list = [skill('notes', { 'SKILL.md': 'one' })];
    upload(office, 'eno', digest('one'));
    expect(await skills.sync(office, list, transfers)).toEqual([digest('one')]);
    expect(await readRun(office)).toBeUndefined();
    expect(existsSync(join(root(), office))).toBe(false);
    await send(office, list, 'one');
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'one' });
  });

  it('keeps the files a run copies until the run has them', async () => {
    await send(office, [skill('notes', { 'SKILL.md': 'one' })], 'one');
    await skills.reading(office, async parts => {
      const file = join(fixture.dir.path, ...parts!, 'standard/notes/SKILL.md');
      await send(office, [skill('notes', { 'SKILL.md': 'two' })], 'two');
      expect(readFileSync(file, 'utf8')).toBe('one');
      expect(versions(office)).toHaveLength(2);
    });
    expect(versions(office)).toHaveLength(1);
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'two' });
  });

  it('gives each computer its own, and none to a run without a computer', async () => {
    const home = pair('Home');
    await send(office, [skill('notes', { 'SKILL.md': 'office' })], 'office');
    await send(home, [skill('notes', { 'SKILL.md': 'home' })], 'home');
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'office' });
    expect(await readRun(home)).toEqual({ 'standard/notes/SKILL.md': 'home' });
    expect(await readRun(undefined)).toBeUndefined();
  });

  it('leaves a list that is being written alone when another computer is removed or a run has its copy', async () => {
    const home = pair('Home');
    await send(office, [skill('notes', { 'SKILL.md': 'one' })], 'one');
    const texts = Array.from({ length: 40 }, (_, index) => `text ${index}`);
    for (const text of texts) upload(office, text);
    const { written } = await beginWriting(office, texts.map((text, index) => skill(`skill-${index}`, { 'SKILL.md': text })));
    expect(versions(office)).toHaveLength(2);
    removeDevices(fixture.store, [home]);
    skills.devicesRemoved();
    await readRun(office);
    expect(versions(office)).toHaveLength(2);
    expect(await written).toEqual([]);
    expect(Object.keys((await readRun(office))!)).toHaveLength(texts.length);
    expect(versions(office)).toHaveLength(1);
  });

  it('keeps nothing of a computer that is removed while its list is written', async () => {
    upload(office, 'one');
    const { written } = await beginWriting(office, [skill('notes', { 'SKILL.md': 'one' })]);
    expect(versions(office)).toHaveLength(1);
    removeDevices(fixture.store, [office]);
    skills.devicesRemoved();
    await written;
    expect(existsSync(join(root(), office))).toBe(false);
  });

  it('removes those of a computer that is no longer paired, after the run that copies them', async () => {
    await send(office, [skill('notes', { 'SKILL.md': 'one' })], 'one');
    await skills.reading(office, async parts => {
      removeDevices(fixture.store, [office]);
      skills.devicesRemoved();
      expect(existsSync(join(fixture.dir.path, ...parts!, 'standard/notes/SKILL.md'))).toBe(true);
    });
    expect(existsSync(join(root(), office))).toBe(false);
    expect(await readRun(office)).toBeUndefined();
  });

  it('starts from the list on the disk and removes what an interrupted change left', async () => {
    await send(office, [skill('notes', { 'SKILL.md': 'one' })], 'one');
    mkdirSync(join(root(), office, 'unfinished', 'standard'), { recursive: true });
    mkdirSync(join(root(), 'a computer nobody knows'), { recursive: true });
    skills = createDeviceSkills(fixture.store);
    skills.start();
    expect(readdirSync(root())).toEqual([office]);
    expect(versions(office)).toHaveLength(1);
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'one' });
  });

  it('writes the files of an unchanged list again when some are gone', async () => {
    const list = [skill('notes', { 'SKILL.md': 'one', 'b.md': 'two', 'c.md': 'two' })];
    const files = { 'standard/notes/SKILL.md': 'one', 'standard/notes/b.md': 'two', 'standard/notes/c.md': 'two' };
    await send(office, list, 'one', 'two');
    rmSync(join(root(), office, versions(office)[0], 'standard/notes/b.md'));
    await send(office, list);
    expect(await readRun(office)).toEqual(files);

    // A backup taken while the list was replaced holds the list alone.
    rmSync(join(root(), office, versions(office)[0]), { recursive: true });
    expect((await skills.sync(office, list, transfers)).sort()).toEqual([digest('one'), digest('two')].sort());
    await send(office, list, 'one', 'two');
    expect(await readRun(office)).toEqual(files);
    expect(versions(office)).toHaveLength(1);
  });

  it('takes a list and its files from computers only', async () => {
    const router = new MethodRouter();
    registerDeviceSkillMethods(router, skills, transfers);
    const context = { device: { deviceId: 'phone', type: 'phone' } } as unknown as MethodContext;
    const refused = { message: 'Server management requires a paired desktop' };
    await expect(async () => router.preparation('deviceSkills.sync')!({ skills: [] } as never, context)).rejects.toMatchObject(refused);
    await expect(async () => router.get('deviceSkills.file.put')!({ sha256: digest('one'), size: 3, clientRequestId: 'r' } as never, context))
      .rejects.toMatchObject(refused);
    expect(existsSync(root())).toBe(false);
  });

  it('takes the lists of one computer one after another', async () => {
    upload(office, 'one');
    const first = skills.sync(office, [skill('notes', { 'SKILL.md': 'one' })], transfers);
    const second = skills.sync(office, [skill('notes', { 'SKILL.md': 'one', 'b.md': 'one' })], transfers);
    expect(await Promise.all([first, second])).toEqual([[], []]);
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'one', 'standard/notes/b.md': 'one' });
  });

  it('keeps the list it had when there is no room for the new one', async () => {
    await send(office, [skill('notes', { 'SKILL.md': 'one' })], 'one');
    vi.mocked(transfers.requireSpace).mockImplementation(() => { throw new Error('No space'); });
    upload(office, 'two');
    await expect(skills.sync(office, [skill('notes', { 'SKILL.md': 'two' })], transfers)).rejects.toThrow('No space');
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'one' });
    vi.mocked(transfers.requireSpace).mockReset();
    await send(office, [skill('notes', { 'SKILL.md': 'two' })]);
    expect(await readRun(office)).toEqual({ 'standard/notes/SKILL.md': 'two' });
  });
});

describe('the computer of a run', () => {
  let fixture: ReturnType<typeof testStore>;
  let office: string;
  let home: string;
  let phone: string;

  const pair = (name: string, type: 'desktop' | 'mobile' = 'desktop') => registerDevice(fixture.store, {
    publicKey: digest(name), name, type, appVersion: '0.63.0', protocolVersion: 2,
  }).deviceId;
  function conversation(id: string, origin: string | null = null) {
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, origin_device_id, status, created_at, updated_at)
      VALUES (?, 'Chat', 'cloud', 'empty', ?, 'running', 1, 1)`).run(id, origin);
  }
  function run(id: string, source: string, device: string | null, conversationId = 'c') {
    fixture.store.db.prepare('INSERT INTO runs (id, conversation_id, source, state, created_by_device_id) VALUES (?, ?, ?, ?, ?)')
      .run(id, conversationId, source, 'finished', device);
  }
  const computer = (runId: string) => computerOfRun(fixture.store, runId);

  beforeEach(() => {
    fixture = testStore();
    office = pair('Office');
    home = pair('Home');
    phone = pair('Phone', 'mobile');
  });
  afterEach(() => fixture.dispose());

  it('is the one that sent the latest message, for a round of a goal as well', () => {
    conversation('c', home);
    run('first', 'user', office);
    run('round', 'goal', null);
    run('second', 'user', home);
    run('from-phone', 'user', phone);
    expect(['first', 'round', 'second', 'from-phone'].map(computer)).toEqual([office, office, home, home]);
  });

  it('is the one the scheduled task or the trigger was made on', () => {
    for (const [table, runs, key, definition] of [
      ['schedules', 'schedule_runs', 'schedule_id', "INSERT INTO schedules (id, definition, timezone, location, created_by_device_id, updated_at) VALUES ('a', '{}', 'UTC', 'cloud', ?, 1)"],
      ['triggers', 'trigger_runs', 'trigger_id', "INSERT INTO triggers (id, definition, location, created_by_device_id, updated_at) VALUES ('a', '{}', 'cloud', ?, 1)"],
    ]) {
      conversation(table);
      run(table, table === 'schedules' ? 'schedule' : 'trigger', null, table);
      fixture.store.db.prepare(definition).run(office);
      if (runs === 'schedule_runs') fixture.store.db.exec(`INSERT INTO ${runs} (id, ${key}, run_id, scheduled_for) VALUES ('r', 'a', '${table}', 1)`);
      else fixture.store.db.exec(`INSERT INTO ${runs} (id, ${key}, run_id) VALUES ('r', 'a', '${table}')`);
      expect(computer(table)).toBe(office);
      run(`${table}-goal`, 'goal', null, table);
      expect(computer(`${table}-goal`)).toBe(office);
      run(`${table}-answer`, 'user', home, table);
      expect(computer(`${table}-answer`)).toBe(home);
    }
  });

  it('is the one the conversation came from when no message names one', () => {
    conversation('c', office);
    run('moved', 'handoff', null);
    expect(computer('moved')).toBe(office);
  });

  it('is the computer in use once the one that sent the message is gone or paired anew', () => {
    conversation('c', office);
    run('first', 'user', office);
    removeDevices(fixture.store, [office]);
    fixture.store.db.prepare('UPDATE devices SET last_seen_at = 5 WHERE id = ?').run(home);
    const again = pair('Office again');
    fixture.store.db.prepare('UPDATE devices SET last_seen_at = 9 WHERE id = ?').run(again);
    expect(computer('first')).toBe(again);
    removeDevices(fixture.store, [home, again]);
    expect(computer('first')).toBeUndefined();
  });
});
