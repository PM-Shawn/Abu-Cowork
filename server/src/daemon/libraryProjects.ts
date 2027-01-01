import { posix } from 'node:path';
import type { methods } from '@abu/protocol';
import type { z } from 'zod';
import { memoryHash, privateFilename } from '@/core/memdir/privateMemory';
import { validMemoryFilename } from '../../../sidecar/src/memoryTarget';
import type { Store } from '../store/store';

type Push = z.output<typeof methods['library.push']['params']>;
type Projects = NonNullable<Push['projects']>;
type Claims = NonNullable<Push['origins']>;
type Origin = Claims[number]['origin'];
type Binding = { origin: Origin; generation: number };
type Version = { sha256: string; syncHash?: string; created?: string };

/** Only observed server bytes can establish or advance a copy relationship. */
export function createLibraryProjects(store: Store) {
  const get = store.db.prepare('SELECT value FROM settings WHERE key = ?');
  const put = store.db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const remove = store.db.prepare('DELETE FROM settings WHERE key = ?');
  const live = store.db.prepare('SELECT sha256 FROM library_entries WHERE path = ? AND deleted = 0');
  const originals = store.db.prepare('SELECT path FROM library_entries WHERE path GLOB ? AND deleted = 0');
  const read = <T>(key: string): T | undefined => {
    const row = get.get(key);
    if (row) return JSON.parse(String(row.value));
  };
  const save = (key: string, value: unknown) => put.run(key, JSON.stringify(value), store.now());
  const firstKey = (path: string) => 'library:first:' + memoryHash(path);
  const generationKey = (path: string) => 'library:generation:' + memoryHash(path);
  const generation = (path: string) => read<number>(generationKey(path)) ?? 0;
  const versionKey = (path: string, sha256: string) => 'library:version:' + memoryHash(path) + ':' + generation(path) + ':' + sha256;
  const sourceKey = (path: string) => 'library:verified:' + memoryHash(path);
  const latestKey = (path: string) => 'library:last:' + memoryHash(path);
  const latestVersion = (path: string) => read<Version>(latestKey(path));
  const projects = () => read<Projects>('library:assignments') ?? [];
  const version = (path: string, sha256: string) => read<Version>(versionKey(path, sha256));
  const current = (path: string) => {
    const row = live.get(path);
    return row && version(path, String(row.sha256));
  };
  function observe(path: string, value: Version | null) {
    if (!value) {
      save(generationKey(path), generation(path) + 1);
      remove.run(firstKey(path));
      remove.run(sourceKey(path));
      return;
    }
    if (!get.get(firstKey(path))) save(firstKey(path), value);
    if (!get.get(versionKey(path, value.sha256))) save(versionKey(path, value.sha256), value);
    save(latestKey(path), value);
  }
  function sourcePath(origin: Origin) {
    if (!/^[a-zA-Z0-9-]{1,220}$/.test(origin.folder)) return;
    const prefix = 'projects/' + origin.folder + '/memory/';
    for (const row of originals.iterate(prefix + '*')) {
      const path = String(row.path);
      const name = path.slice(prefix.length);
      if (validMemoryFilename(name) && memoryHash(name) === origin.filenameHash) return path;
    }
  }
  function same(left: Version, right: Version) {
    return left.sha256 === right.sha256 || (!!left.syncHash && left.syncHash === right.syncHash);
  }
  function confirm(path: string, proposed?: Origin): Origin | undefined {
    const binding = read<Binding>(sourceKey(path));
    const origin = binding?.origin ?? proposed;
    const parts = path.split('/');
    if (!origin || parts.length !== 4 || parts[0] !== 'projects' || parts[2] !== 'memory'
      || !validMemoryFilename(parts[3]) || !projects().some(p => p.key === parts[1] && p.owns && p.folder === origin.folder)) return;
    const from = sourcePath(origin);
    const target = current(path);
    if (!from || !target || (binding && binding.generation !== generation(from))) return;
    if (!binding) {
      const original = version(from, origin.sha256);
      const first = read<Version>(firstKey(path));
      if (!first || !original || !same(first, original)) return;
      const name = posix.basename(from);
      const imported = 'import_' + memoryHash('memory/' + name + original.sha256);
      const filename = parts[3];
      if (filename !== name && filename !== privateFilename(name, undefined, original.sha256)
        && !(filename.startsWith(imported) && /^(_[1-9][0-9]*)?\.md$/i.test(filename.slice(imported.length)))) return;
    }
    const latest = current(from);
    const previous = binding && version(from, origin.sha256);
    const verified = latest && (same(target, latest) || (previous && same(previous, latest)))
      ? { ...origin, sha256: latest.sha256 } : origin;
    if (!binding || binding.origin.sha256 !== verified.sha256) {
      save(sourceKey(path), { origin: verified, generation: generation(from) });
    }
    return verified;
  }
  function rename(from: string, path: string) {
    const origin = read<Binding>(sourceKey(from));
    if (origin && !get.get(sourceKey(path))) save(sourceKey(path), origin);
  }
  function exchange(incoming: Projects, origins: Claims) {
    const accepted = projects();
    const owners = new Set(accepted.filter(item => item.owns).map(item => item.folder));
    const seen = new Set(accepted.map(item => item.key));
    const before = accepted.length;
    for (const item of incoming) {
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      // Several projects known on the first computer can share the initial grant.
      accepted.push({ ...item, owns: item.owns && !owners.has(item.folder) });
    }
    if (accepted.length !== before) save('library:assignments', accepted);
    const confirmed = origins.flatMap(({ path, origin }) => {
      const saved = confirm(path, origin);
      return saved && saved.folder === origin.folder && saved.filenameHash === origin.filenameHash
        ? [{ path, origin: saved }] : [];
    });
    return { projects: accepted, confirmed };
  }
  function matches(path: string, digest: string) {
    const previous = version(path, digest);
    const now = current(path);
    return previous && now && same(previous, now);
  }
  return { projects, observe, current, latestVersion, matches, confirm, rename, exchange };
}
