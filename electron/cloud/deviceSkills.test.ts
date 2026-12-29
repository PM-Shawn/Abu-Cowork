import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_COPY_DENYLIST } from '@/core/plugin/fsOps';
import { deviceSkillList, MAX_DEVICE_SKILL_FILE_BYTES } from '../../protocol/src/methods/deviceSkills';
import { testDir, type TestDir } from '../../server/src/testing/fixtures';
import { createDeviceSkills, SKIPPED_NAMES } from './deviceSkills.cjs';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

describe('the skills this computer sends to its server', () => {
  let dir: TestDir;
  let installed: unknown[];
  let warn: ReturnType<typeof vi.spyOn>;
  let skills: ReturnType<typeof createDeviceSkills>;

  const shared = (name: string) => ({ source: 'standard', name, directory: join(dir.path, '.agents/skills', name) });
  const packageOf = (path: string) => join(dir.path, '.abu/plugin-packages', path);
  const record = (more: Record<string, unknown> = {}) => ({
    key: 'tools@market', name: 'tools', marketplace: 'market', version: '1.0.0',
    installedAt: 1, enabled: true, contributed: { skills: [], agents: [], mcpServers: [] }, ...more,
  });

  function write(path: string, text: string): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  beforeEach(() => {
    dir = testDir();
    installed = [];
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    skills = createDeviceSkills({ home: dir.path, readInstalled: async () => JSON.stringify(installed) });
  });
  afterEach(() => {
    warn.mockRestore();
    dir.remove();
  });

  it('lists the files of a shared skill, without those a plugin copy leaves out', async () => {
    write(join(shared('notes').directory, 'SKILL.md'), 'manifest');
    chmodSync(write(join(shared('notes').directory, 'bin/run.sh'), 'run'), 0o755);
    write(join(shared('notes').directory, 'node_modules/x/index.js'), 'x');
    write(join(shared('notes').directory, '.DS_Store'), 'x');
    const list = await skills.list([shared('notes')]);
    expect(list).toEqual([{ source: 'standard', name: 'notes', files: [
      { path: 'SKILL.md', sha256: digest('manifest'), size: 8, executable: false },
      { path: 'bin/run.sh', sha256: digest('run'), size: 3, executable: process.platform !== 'win32' },
    ] }]);
    expect(deviceSkillList.parse(list)).toEqual(list);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves out the same names as the copy of a plugin', () => {
    expect([...SKIPPED_NAMES].sort()).toEqual([...PLUGIN_COPY_DENYLIST].sort());
  });

  it('takes the skills of an installed package, by its folder or by the paths it names', async () => {
    const byFolder = packageOf('market/tools/1.0.0/skills/draw');
    const root = packageOf('market/single/2.0.0');
    write(join(byFolder, 'SKILL.md'), 'draw');
    write(join(root, 'SKILL.md'), 'single');
    installed = [record(), record({ key: 'single@market', name: 'single', version: '2.0.0', skillPaths: ['.'] })];
    const list = await skills.list([
      { source: 'plugin', name: 'draw', directory: byFolder }, { source: 'plugin', name: 'single', directory: root },
    ]);
    expect(list.map(({ name }: { name: string }) => name)).toEqual(['draw', 'single']);
  });

  it('refuses every folder that is no skill of the two places', async () => {
    const outside = write(join(dir.path, 'Documents/secret/SKILL.md'), 'secret');
    const older = write(packageOf('market/tools/0.9.0/skills/draw/SKILL.md'), 'old');
    const other = write(packageOf('market/tools/1.0.0/docs/draw/SKILL.md'), 'docs');
    const organization = write(packageOf('enterprise/tools/1.0.0/skills/draw/SKILL.md'), 'organization');
    write(join(shared('notes').directory, 'inner/SKILL.md'), 'inner');
    installed = [record(), record({ key: 'tools@enterprise', marketplace: 'enterprise' })];
    expect(await skills.list([
      { source: 'standard', name: 'secret', directory: dirname(outside) },
      { source: 'standard', name: 'up', directory: join(dir.path, '.agents/skills/../../Documents/secret') },
      { source: 'standard', name: 'all', directory: join(dir.path, '.agents/skills') },
      { source: 'standard', name: 'inner', directory: join(shared('notes').directory, 'inner') },
      { source: 'plugin', name: 'old', directory: dirname(older) },
      { source: 'plugin', name: 'docs', directory: dirname(other) },
      { source: 'plugin', name: 'organization', directory: dirname(organization) },
      { source: 'user', name: 'secret', directory: dirname(outside) },
    ])).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(8);
  });

  it('leaves out one skill with a link, a missing folder or a file too large, and lists the others', async () => {
    write(join(shared('good').directory, 'SKILL.md'), 'good');
    write(join(shared('linked').directory, 'SKILL.md'), 'linked');
    symlinkSync(join(shared('good').directory, 'SKILL.md'), join(shared('linked').directory, 'other.md'));
    symlinkSync(shared('good').directory, shared('folder-link').directory);
    truncateSync(write(join(shared('large').directory, 'SKILL.md'), 'x'), MAX_DEVICE_SKILL_FILE_BYTES + 1);
    const list = await skills.list(['linked', 'folder-link', 'missing', 'large', 'good'].map(shared));
    expect(list.map(({ name }: { name: string }) => name)).toEqual(['good']);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('keeps the first of two skills one computer cannot tell apart', async () => {
    write(join(shared('notes').directory, 'SKILL.md'), 'shared');
    const plugin = packageOf('market/tools/1.0.0/skills/notes');
    write(join(plugin, 'SKILL.md'), 'plugin');
    installed = [record()];
    const list = await skills.list([shared('notes'), { source: 'plugin', name: 'Notes', directory: plugin }]);
    expect(list).toMatchObject([{ source: 'standard', name: 'notes' }]);
  });

  it('reads a changed file again and opens only the contents of the last list', async () => {
    const file = write(join(shared('notes').directory, 'SKILL.md'), 'one');
    await skills.list([shared('notes')]);
    const handle = await skills.openForUpload(digest('one'));
    expect(await handle.readFile('utf8')).toBe('one');
    await handle.close();

    writeFileSync(file, 'other');
    expect(await skills.list([shared('notes')])).toMatchObject([{ files: [{ sha256: digest('other'), size: 5 }] }]);
    await expect(skills.openForUpload(digest('one'))).rejects.toThrow('No skill of this computer has this content');
  });

  it('opens no file through a folder that became a link after the list was read', async () => {
    write(join(shared('notes').directory, 'SKILL.md'), 'one');
    await skills.list([shared('notes')]);
    rmSync(shared('notes').directory, { recursive: true });
    write(join(dir.path, 'elsewhere/SKILL.md'), 'one');
    symlinkSync(join(dir.path, 'elsewhere'), shared('notes').directory);
    await expect(skills.openForUpload(digest('one'))).rejects.toThrow('A skill folder cannot be a link');
  });

  it('works with no install record and refuses a damaged one', async () => {
    write(join(shared('notes').directory, 'SKILL.md'), 'one');
    const none = createDeviceSkills({ home: dir.path, readInstalled: async () => null });
    expect(await none.list([shared('notes')])).toHaveLength(1);
    const damaged = createDeviceSkills({ home: dir.path, readInstalled: async () => '{}' });
    await expect(damaged.list([shared('notes')])).rejects.toThrow('Invalid plugin install record');
  });
});
