import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { deviceSkillList, type DeviceSkill } from '@abu/protocol';
import { z } from 'zod';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodRouter } from '../link/session';
import type { TransferRegistry } from '../link/transfers';
import { getDevice } from '../store/devices';
import type { Store } from '../store/store';
import { makeDirectory, syncDirectory } from './runState';

/**
 * The skills each paired computer has from its plugins and from `~/.agents/skills`. A computer
 * sends its whole list; the server keeps it beside the library, so a backup holds it as well:
 * `home/.abu/device-skills/<device>/list.json` names the folder with the files of the list. A new
 * list gets a folder of its own, and the old one goes once no run copies from it.
 */

const LIST_FILE = 'list.json';
const savedList = z.strictObject({ version: z.uuid(), skills: deviceSkillList });
type SavedList = z.output<typeof savedList>;

const folderParts = ['home', '.abu', 'device-skills'];

export function createDeviceSkills(store: Store) {
  const root = join(store.dataDir, ...folderParts);
  const staging = join(store.dataDir, 'staging', 'device-skills');
  /** The folders in use, by the number of uses: a run copies from one, a new list is written into one. */
  const uses = new Map<string, number>();
  const working = new Map<string, Promise<unknown>>();

  function hold(folder: string): () => void {
    uses.set(folder, (uses.get(folder) ?? 0) + 1);
    return () => {
      const left = uses.get(folder)! - 1;
      if (left) uses.set(folder, left);
      else uses.delete(folder);
    };
  }

  const deviceFolder = (deviceId: string) => join(root, deviceId);
  const uploaded = (deviceId: string) => join(staging, deviceId, 'complete');

  function current(deviceId: string): SavedList | undefined {
    const file = join(deviceFolder(deviceId), LIST_FILE);
    if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
    return savedList.parse(JSON.parse(readFileSync(file, 'utf8')));
  }

  /** Removes the folders that no list names and that are not in use, and everything of a computer that is no longer paired. */
  function prune(deviceId: string): void {
    const folder = deviceFolder(deviceId);
    if (!lstatSync(folder, { throwIfNoEntry: false })) return;
    const paired = getDevice(store, deviceId) !== undefined;
    const kept = paired ? current(deviceId)?.version : undefined;
    let inUse = false;
    for (const name of readdirSync(folder)) {
      if (kept && (name === LIST_FILE || name === kept)) continue;
      if (uses.has(join(folder, name))) inUse = true;
      else rmSync(join(folder, name), { recursive: true, force: true });
    }
    if (!kept && !inUse) rmSync(folder, { recursive: true, force: true });
    if (!paired) rmSync(join(staging, deviceId), { recursive: true, force: true });
  }

  function pruneAll(): void {
    if (!lstatSync(root, { throwIfNoEntry: false })) return;
    for (const deviceId of readdirSync(root)) prune(deviceId);
  }

  function isFileOf(path: string | undefined, size: number): path is string {
    const info = path === undefined ? undefined : lstatSync(path, { throwIfNoEntry: false });
    return !!info?.isFile() && info.size === size;
  }

  /** Whether the copy holds the content `sha256`. The file is on the disk when this resolves. */
  async function copy(from: string, to: string, sha256: string, executable: boolean): Promise<boolean> {
    await using source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
    await using target = await open(to, 'wx', executable ? 0o700 : 0o600);
    const hash = createHash('sha256');
    await writeFile(target, (async function* () {
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        hash.update(chunk as Buffer);
        yield chunk as Buffer;
      }
    })());
    await target.sync();
    return hash.digest('hex') === sha256;
  }

  /** Replaces the list of the computer, or returns the contents that are missing and leaves the list as it is. */
  async function replace(deviceId: string, skills: DeviceSkill[], transfers: TransferRegistry): Promise<string[]> {
    const before = current(deviceId);
    const kept = new Map<string, string>();
    for (const { source, name, files } of before?.skills ?? []) {
      for (const file of files) kept.set(file.sha256, join(deviceFolder(deviceId), before!.version, source, name, file.path));
    }
    const missing = new Set<string>();
    const contents = new Map<string, string>();
    let size = 0;
    for (const file of skills.flatMap(skill => skill.files)) {
      size += file.size;
      const from = [join(uploaded(deviceId), file.sha256), kept.get(file.sha256)].find(path => isFileOf(path, file.size));
      if (from) contents.set(file.sha256, from);
      else missing.add(file.sha256);
    }
    if (missing.size) return [...missing];
    // A restored backup can hold a list whose files are not all there; those are written again.
    const complete = before?.skills.every(({ source, name, files }) =>
      files.every(file => isFileOf(join(deviceFolder(deviceId), before.version, source, name, file.path), file.size)));
    if (complete && JSON.stringify(before!.skills) === JSON.stringify(skills)) return [];

    transfers.requireSpace(store.dataDir, size);
    const version = randomUUID();
    const folder = join(deviceFolder(deviceId), version);
    const release = hold(folder);
    try {
      makeDirectory(folder, 0o700);
      const folders = new Set([folder]);
      for (const { source, name, files } of skills) {
        for (const file of files) {
          const to = join(folder, source, name, file.path);
          mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
          for (let parent = dirname(to); parent !== folder; parent = dirname(parent)) folders.add(parent);
          // Content that is no longer what it was is asked for again.
          if (!await copy(contents.get(file.sha256)!, to, file.sha256, file.executable)) missing.add(file.sha256);
        }
      }
      if (missing.size) {
        for (const sha256 of missing) rmSync(join(uploaded(deviceId), sha256), { force: true });
        return [...missing];
      }
      for (const directory of folders) syncDirectory(directory);
      const temporary = join(folder, LIST_FILE);
      await writeFile(temporary, JSON.stringify({ version, skills } satisfies SavedList), { mode: 0o600, flag: 'wx', flush: true });
      await rename(temporary, join(deviceFolder(deviceId), LIST_FILE));
      syncDirectory(deviceFolder(deviceId));
    } finally {
      release();
      prune(deviceId);
    }
    await rm(uploaded(deviceId), { recursive: true, force: true });
    return [];
  }

  return {
    /** Before the first run: nothing reads a folder yet. */
    start: pruneAll,
    /** After a computer was removed. */
    devicesRemoved: pruneAll,
    /** The contents the server lacks; none once the list is in place. The lists of one computer are taken one after another. */
    sync(deviceId: string, skills: DeviceSkill[], transfers: TransferRegistry): Promise<string[]> {
      const next = (working.get(deviceId) ?? Promise.resolve()).then(() => replace(deviceId, skills, transfers));
      const settled = next.then(() => undefined, () => undefined);
      working.set(deviceId, settled);
      void settled.then(() => { if (working.get(deviceId) === settled) working.delete(deviceId); });
      return next;
    },
    offer(deviceId: string, file: { sha256: string; size: number; clientRequestId: string }, transfers: TransferRegistry) {
      const { sha256, size } = file;
      const transferId = transfers.offerUpload(deviceId, join(staging, deviceId, 'incoming'), { path: sha256, sha256, size },
        file.clientRequestId, stagedPath => {
          mkdirSync(uploaded(deviceId), { recursive: true, mode: 0o700 });
          renameSync(stagedPath, join(uploaded(deviceId), sha256));
        });
      return { transferId, kind: 'upload' as const, offset: transfers.uploadOffset(transferId) };
    },
    /**
     * Runs `work` with the folder of the computer's skills, as path parts below the data folder;
     * undefined when it has none. The folder stays while `work` runs.
     */
    async reading<T>(deviceId: string | undefined, work: (parts: string[] | undefined) => Promise<T>): Promise<T> {
      const list = deviceId !== undefined && getDevice(store, deviceId) ? current(deviceId) : undefined;
      if (deviceId === undefined || !list) return work(undefined);
      const release = hold(join(deviceFolder(deviceId), list.version));
      try {
        return await work([...folderParts, deviceId, list.version]);
      } finally {
        release();
        prune(deviceId);
      }
    },
  };
}

export type DeviceSkills = ReturnType<typeof createDeviceSkills>;

/**
 * The paired computer whose skills a run uses: the one that sent the latest message of the
 * conversation, else the one that made the automation behind it, else the one the conversation
 * came from. When none of them is paired any more, the computer that connected last.
 */
export function computerOfRun(store: Pick<Store, 'db'>, runId: string): string | undefined {
  const row = store.db.prepare(`WITH this AS (SELECT rowid AS position, conversation_id FROM runs WHERE id = ?),
    candidates (id, rank, position) AS (
      SELECT r.created_by_device_id, 1, r.rowid FROM runs r, this WHERE r.conversation_id = this.conversation_id AND r.rowid <= this.position
      UNION ALL SELECT s.created_by_device_id, 2, 0 FROM schedules s, schedule_runs u, runs r, this
        WHERE s.id = u.schedule_id AND u.run_id = r.id AND r.conversation_id = this.conversation_id
      UNION ALL SELECT t.created_by_device_id, 2, 0 FROM triggers t, trigger_runs u, runs r, this
        WHERE t.id = u.trigger_id AND u.run_id = r.id AND r.conversation_id = this.conversation_id
      UNION ALL SELECT c.origin_device_id, 3, 0 FROM conversations c, this WHERE c.id = this.conversation_id
      UNION ALL SELECT d.id, 4, COALESCE(d.last_seen_at, d.paired_at) FROM devices d)
    SELECT d.id FROM candidates c JOIN devices d ON d.id = c.id WHERE d.type = 'desktop' AND d.removed_at IS NULL
    ORDER BY c.rank, c.position DESC LIMIT 1`).get(runId);
  return row && String(row.id);
}

export function registerDeviceSkillMethods(router: MethodRouter, skills: DeviceSkills, transfers: TransferRegistry): void {
  router.registerPrepared('deviceSkills.sync', (params, context) => skills.sync(requireDesktop(context), params.skills, transfers),
    (_params, _context, missing) => (missing.length ? { missing } : { ok: true as const }));
  router.register('deviceSkills.file.put', (params, context) => skills.offer(requireDesktop(context), params, transfers));
}
