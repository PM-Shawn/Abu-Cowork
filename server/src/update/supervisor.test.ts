import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { restartRestoredServices, restoreCurrent, restoreInstalledTools, restorePendingVersion, supervise, waitForStartup } from './supervisor';

afterEach(() => vi.useRealTimers());

describe('supervisor startup', () => {
  it('keeps the running version when the marker is missing or identifies a different release', () => {
    const root = mkdtempSync(resolve('.agent/pending-version-'));
    try {
      for (const name of ['versions/1.0.0', 'versions/1.1.0', 'update']) mkdirSync(join(root, name), { recursive: true });
      symlinkSync('versions/1.0.0', join(root, 'previous'));
      symlinkSync('versions/1.1.0', join(root, 'current'));
      const log = vi.fn();
      restorePendingVersion(root, root, log);
      writeFileSync(join(root, 'update/pending'), JSON.stringify({ from: '1.0.0', to: '1.2.0' }));
      restorePendingVersion(root, root, log);
      expect(log).toHaveBeenCalledTimes(2);
      expect(readlinkSync(join(root, 'current'))).toBe('versions/1.1.0');
      writeFileSync(join(root, 'update/pending'), JSON.stringify({ from: '1.0.0', to: '1.1.0' }));
      restorePendingVersion(root, root, log);
      expect(readlinkSync(join(root, 'current'))).toBe('versions/1.0.0');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('restores the helper release with the server after a failed installer trial', () => {
    const root = mkdtempSync(resolve('.agent/helper-trial-'));
    try {
      for (const directory of ['versions/new', 'versions/old', 'host-tools/new', 'host-tools/old']) {
        mkdirSync(join(root, directory), { recursive: true });
      }
      for (const [name, destination] of Object.entries({
        current: 'versions/new', previous: 'versions/old', 'install-trial': 'versions/new',
        'previous-tools': 'host-tools/old', 'installed-tools': 'host-tools/new',
      })) symlinkSync(destination, join(root, name));
      mkdirSync(join(root, 'update'));
      writeFileSync(join(root, 'update/pending'), '');
      expect(restoreInstalledTools(root, root)).toBe(true);
      expect(readlinkSync(join(root, 'current'))).toBe('versions/old');
      expect(readlinkSync(join(root, 'installed-tools'))).toBe('host-tools/old');
      expect(restoreInstalledTools(root, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('keeps the installed release when the server fails after the installer trial passed', () => {
    const root = mkdtempSync(resolve('.agent/helper-trial-'));
    try {
      for (const directory of ['versions/new', 'versions/old', 'host-tools/new', 'host-tools/old', 'update']) {
        mkdirSync(join(root, directory), { recursive: true });
      }
      // The installer stopped after the trial passed and before it removed its trial link.
      for (const [name, destination] of Object.entries({
        current: 'versions/new', previous: 'versions/old', 'install-trial': 'versions/new',
        'previous-tools': 'host-tools/old', 'installed-tools': 'host-tools/new',
      })) symlinkSync(destination, join(root, name));
      expect(restoreInstalledTools(root, root)).toBe(false);
      expect(readlinkSync(join(root, 'current'))).toBe('versions/new');
      expect(readlinkSync(join(root, 'installed-tools'))).toBe('host-tools/new');
      expect(existsSync(join(root, 'install-trial'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('only accepts a health report from the child IPC channel', async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    const startup = waitForStartup(child as ChildProcess);
    child.emit('message', { type: 'other' });
    child.emit('message', { type: 'abu:healthy' });
    await expect(startup).resolves.toBe('healthy');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('detects a process exit before the health report', async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    const startup = waitForStartup(child as ChildProcess);
    child.emit('exit', 1, null);
    await expect(startup).resolves.toBe('exited');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits 120 seconds for the health report', async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    const startup = waitForStartup(child as ChildProcess);
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(startup).resolves.toBe('timeout');
    expect(child.listenerCount('message')).toBe(0);
  });

  it('atomically points current at the previous version and clears the marker', () => {
    mkdirSync(resolve('.agent'), { recursive: true });
    const root = mkdtempSync(resolve('.agent/supervisor-test-'));
    try {
      const install = join(root, 'opt');
      const data = join(root, 'data');
      mkdirSync(join(install, 'versions', 'old'), { recursive: true });
      mkdirSync(join(install, 'versions', 'new'));
      mkdirSync(join(data, 'update'), { recursive: true });
      symlinkSync('versions/old', join(install, 'previous'));
      symlinkSync('versions/new', join(install, 'current'));
      writeFileSync(join(data, 'update', 'pending'), '');
      restoreCurrent(install, data);
      expect(readlinkSync(join(install, 'current'))).toBe('versions/old');
      expect(existsSync(join(data, 'update', 'pending'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('clears the start count of both services before it starts the version it went back to', () => {
    const calls: string[][] = [];
    restartRestoredServices((file, args) => { calls.push([file, ...args]); });
    expect(calls).toEqual([
      ['systemctl', 'reset-failed', 'abu.service', 'abu-envctl.service'],
      ['systemctl', '--no-block', 'restart', 'abu-envctl.service', 'abu.service'],
    ]);
  });

  it('restarts the previous version when the trial process exits', async () => {
    vi.useFakeTimers();
    mkdirSync(resolve('.agent'), { recursive: true });
    const root = mkdtempSync(resolve('.agent/supervisor-test-'));
    try {
      const install = join(root, 'opt');
      const data = join(root, 'data');
      const witness = join(root, 'previous-started');
      for (const version of ['old', 'new']) {
        const directory = join(install, 'versions', version);
        mkdirSync(join(directory, 'bin'), { recursive: true });
        mkdirSync(join(directory, 'node', 'bin'), { recursive: true });
        symlinkSync(process.execPath, join(directory, 'node', 'bin', 'node'));
        writeFileSync(join(directory, 'bin', 'abu-server.mjs'), version === 'old'
          ? `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(witness)}, 'old');`
          : 'process.exitCode = 1;');
      }
      symlinkSync('versions/old', join(install, 'previous'));
      symlinkSync('versions/new', join(install, 'current'));
      mkdirSync(join(data, 'update'), { recursive: true });
      writeFileSync(join(data, 'update', 'pending'), '');

      await expect(supervise(install, data, false)).resolves.toBe(0);
      expect(readlinkSync(join(install, 'current'))).toBe('versions/old');
      expect(existsSync(witness)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * The links and the empty marker `install.sh` leaves before it restarts `abu.service` to try
   * a release: `current` and `install-trial` name the new release, `previous` the running one.
   */
  function installerTrial(root: string, servers: { old: string; new: string }) {
    const install = join(root, 'opt');
    const data = join(root, 'data');
    for (const version of ['old', 'new'] as const) {
      const directory = join(install, 'versions', version);
      mkdirSync(join(directory, 'bin'), { recursive: true });
      mkdirSync(join(directory, 'node', 'bin'), { recursive: true });
      symlinkSync(process.execPath, join(directory, 'node', 'bin', 'node'));
      writeFileSync(join(directory, 'bin', 'abu-server.mjs'), servers[version]);
      mkdirSync(join(install, 'host-tools', version), { recursive: true });
    }
    for (const [name, target] of Object.entries({
      previous: 'versions/old', current: 'versions/new', 'install-trial': 'versions/new',
      'previous-tools': 'host-tools/old', 'installed-tools': 'host-tools/new',
    })) symlinkSync(join(install, target), join(install, name));
    mkdirSync(join(data, 'update'), { recursive: true });
    writeFileSync(join(data, 'update', 'pending'), '');
    return { install, data };
  }

  it('keeps the release the installer is trying once it reports health', async () => {
    mkdirSync(resolve('.agent'), { recursive: true });
    const root = mkdtempSync(resolve('.agent/supervisor-trial-'));
    try {
      const { install, data } = installerTrial(root, {
        old: 'process.exitCode = 3;',
        // The daemon reports health only when the supervisor says this start is a trial.
        new: "if (process.env.ABU_UPDATE_TRIAL === '1') process.send({ type: 'abu:healthy' }); else process.exitCode = 3;",
      });
      await expect(supervise(install, data, true)).resolves.toBe(0);
      expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions/new'));
      expect(readlinkSync(join(install, 'installed-tools'))).toBe(join(install, 'host-tools/new'));
      expect(existsSync(join(data, 'update', 'pending'))).toBe(false);
      // `--restore-current` runs after every stop and leaves a finished trial alone.
      expect(restorePendingVersion(install, data, vi.fn())).toBe(false);
      expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions/new'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores the previous release and its helper tools when the trial never reports health', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mkdirSync(resolve('.agent'), { recursive: true });
    const root = mkdtempSync(resolve('.agent/supervisor-trial-'));
    try {
      const witness = join(root, 'previous-started.json');
      const { install, data } = installerTrial(root, {
        old: `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ trial: process.env.ABU_UPDATE_TRIAL }));`,
        // Serves without ever reporting health.
        new: 'setInterval(() => {}, 1_000);',
      });
      const trial = supervise(install, data, true);
      await vi.advanceTimersByTimeAsync(120_000);
      // systemd sees the restore status, and `ExecStopPost=… --restore-current` runs as root.
      await expect(trial).resolves.toBe(75);
      expect(restorePendingVersion(install, data)).toBe(true);
      expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions/old'));
      expect(readlinkSync(join(install, 'installed-tools'))).toBe(join(install, 'host-tools/old'));
      expect(existsSync(join(install, 'install-trial'))).toBe(false);
      // The restarted service runs the previous release as an ordinary start and ends the trial.
      await expect(supervise(install, data, true)).resolves.toBe(0);
      expect(JSON.parse(readFileSync(witness, 'utf8'))).toEqual({ trial: '0' });
      expect(existsSync(join(data, 'update', 'pending'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes ABU_DATA_DIR and the active version ABU_RESOURCE_DIR to the daemon', async () => {
    mkdirSync(resolve('.agent'), { recursive: true });
    const root = mkdtempSync(resolve('.agent/supervisor-env-'));
    try {
      const install = join(root, 'opt');
      const data = join(root, 'data');
      const witness = join(root, 'env.json');
      const versionDir = join(install, 'versions', '1.0.0');
      mkdirSync(join(versionDir, 'bin'), { recursive: true });
      mkdirSync(join(versionDir, 'node', 'bin'), { recursive: true });
      mkdirSync(join(versionDir, 'resources', 'builtin-skills'), { recursive: true });
      symlinkSync(process.execPath, join(versionDir, 'node', 'bin', 'node'));
      writeFileSync(join(versionDir, 'bin', 'abu-server.mjs'),
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ dataDir: process.env.ABU_DATA_DIR, resourceDir: process.env.ABU_RESOURCE_DIR }));`);
      symlinkSync('versions/1.0.0', join(install, 'current'));

      await expect(supervise(install, data, false)).resolves.toBe(0);
      const passed = JSON.parse(readFileSync(witness, 'utf8')) as { dataDir: string; resourceDir: string };
      expect(passed.dataDir).toBe(data);
      expect(passed.resourceDir).toBe(realpathSync(join(versionDir, 'resources')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts the activated release in the same supervisor and reads its image version', async () => {
    mkdirSync(resolve('.scratch'), { recursive: true });
    const root = mkdtempSync(resolve('.scratch/supervisor-switch-'));
    try {
      mkdirSync(join(root, 'update'));
      for (const version of ['1.0.0', '1.1.0']) {
        const directory = join(root, 'versions', version);
        mkdirSync(join(directory, 'bin'), { recursive: true });
        mkdirSync(join(directory, 'node/bin'), { recursive: true });
        symlinkSync(process.execPath, join(directory, 'node/bin/node'));
        writeFileSync(join(directory, 'image.env'), 'ABU_ENV_IMAGE_VERSION=v' + version);
        writeFileSync(join(directory, 'bin/abu-server.mjs'), version === '1.0.0' ? [
          "import { symlinkSync, renameSync, writeFileSync } from 'node:fs';",
          "const root = process.env.ABU_DATA_DIR;",
          "symlinkSync('versions/1.0.0', root + '/previous');",
          "writeFileSync(root + '/update/pending', JSON.stringify({ from: '1.0.0', to: '1.1.0' }));",
          "symlinkSync('versions/1.1.0', root + '/next'); renameSync(root + '/next', root + '/current');",
          "process.channel.ref(); process.send({type: 'abu:restart'});",
        ].join('\n') : [
          "import { writeFileSync } from 'node:fs';",
          "writeFileSync(process.env.ABU_DATA_DIR + '/trial.json', JSON.stringify([process.ppid, process.env.ABU_UPDATE_TRIAL, process.env.ABU_ENV_IMAGE_VERSION]));",
          "process.send({type: 'abu:healthy'});",
        ].join('\n'));
      }
      symlinkSync('versions/1.0.0', join(root, 'current'));
      expect(await supervise(root, root, false)).toBe(0);
      expect(JSON.parse(readFileSync(join(root, 'trial.json'), 'utf8'))).toEqual([process.pid, '1', 'v1.1.0']);
      expect(existsSync(join(root, 'update/pending'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
