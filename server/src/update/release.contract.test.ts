import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundlePrograms, programEntries, releaseManifest } from '../../../scripts/release-server.mjs';
import { release } from './check';
import { resolveWorkerPath } from '../cli/main';
import { DAEMON_REQUIRED_ENV, REQUIRED_DAEMON_ENV_VARS, WORKER_FILENAME, daemonOptionsFrom } from '../daemon/main';

const root = resolve('.');
const testRelease = {
  cn: 'https://cn.example.invalid/abu', global: 'https://global.example.invalid/abu',
  key: 'MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=',
};
const scratchBase = resolve('.agent');
const cleanupPaths: string[] = [];

function createScratchDir(prefix: string): string {
  mkdirSync(scratchBase, { recursive: true });
  const directory = mkdtempSync(join(scratchBase, prefix));
  cleanupPaths.push(directory);
  return directory;
}

// Synchronous child-process spawns of the bundled server measured 5205 ms under concurrent Vitest runs.
const SPAWN_TIMEOUT_MS = 15_000;

it('writes a release manifest the server accepts, carrying the time it was issued and the envctl protocol it needs', () => {
  const sha256 = 'a'.repeat(64);
  const written = releaseManifest({
    version: '1.2.3', imageVersion: 'v1-d1-d0', files: { 'install.sh': { sha256, size: 1, version: '1.2.3' } }, containers: undefined,
  }, new Date(Date.UTC(2026, 11, 10, 3)));
  const { version: envctlProtocol } = JSON.parse(readFileSync(resolve('server/envctl/protocol.json'), 'utf8')) as { version: number };
  expect(release.parse(JSON.parse(written.toString('utf8')))).toEqual({
    version: '1.2.3', imageVersion: 'v1-d1-d0', issuedAt: '2026-12-10T03:00:00.000Z', envctlProtocol,
    files: { 'install.sh': { sha256, size: 1, version: '1.2.3' } },
  });
  // A manifest from before the protocol number tells nothing about envctl, so the server refuses it.
  const { envctlProtocol: _omitted, ...older } = JSON.parse(written.toString('utf8')) as Record<string, unknown>;
  expect(release.safeParse(older).success).toBe(false);
});

describe('server release and installer contract', () => {
  let stage: string;
  let program: string;
  let symlinkBin: string;
  let probe: string;
  let probeLink: string;

  beforeAll(async () => {
    stage = createScratchDir('release-contract-');
    program = join(stage, 'program');
    await bundlePrograms(program, testRelease);

    mkdirSync(join(program, 'node', 'bin'), { recursive: true });
    symlinkSync(process.execPath, join(program, 'node', 'bin', 'node'));
    mkdirSync(join(program, 'node_modules', '@abu'), { recursive: true });
    symlinkSync(resolve('link-native'), join(program, 'node_modules', '@abu', 'link-native'));
    symlinkBin = join(stage, 'abu-link');
    symlinkSync(join(program, 'bin', 'abu'), symlinkBin);

    probe = join(stage, 'probe');
    mkdirSync(join(probe, 'bin'), { recursive: true });
    mkdirSync(join(probe, 'node', 'bin'), { recursive: true });
    mkdirSync(join(probe, 'resources', 'builtin-skills'), { recursive: true });
    symlinkSync(process.execPath, join(probe, 'node', 'bin', 'node'));
    writeFileSync(join(probe, 'bin', 'abu'), readFileSync(join(program, 'bin', 'abu')), { mode: 0o755 });
    writeFileSync(join(probe, 'bin', 'abu-server.mjs'), [
      'process.stdout.write(JSON.stringify({',
      '  argv: process.argv.slice(2),',
      '  ABU_ADMIN_SOCKET: process.env.ABU_ADMIN_SOCKET,',
      '  ABU_RESOURCE_DIR: process.env.ABU_RESOURCE_DIR,',
      '}));',
    ].join('\n'));
    probeLink = join(stage, 'probe-abu');
    symlinkSync(join(probe, 'bin', 'abu'), probeLink);
  });

  afterAll(() => {
    for (const directory of cleanupPaths.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it('keeps REQUIRED_DAEMON_ENV_VARS in exact sync with daemonOptionsFrom', () => {
    const completeEnv: NodeJS.ProcessEnv = Object.fromEntries(
      REQUIRED_DAEMON_ENV_VARS.map((name) => [name, name === DAEMON_REQUIRED_ENV.resourceDir ? root : 'v0-test']),
    );
    const options = daemonOptionsFrom(completeEnv, {}, '0.63.0', `/opt/abu/current/bin/${WORKER_FILENAME}`);
    expect(options.runs?.imageVersion).toBe('v0-test');
    expect(options.runs?.resourceDir).toBe(root);

    for (const missing of REQUIRED_DAEMON_ENV_VARS) {
      const partial = { ...completeEnv };
      delete partial[missing];
      expect(() => daemonOptionsFrom(partial, {}, '0.63.0', `/opt/abu/current/bin/${WORKER_FILENAME}`)).toThrow(missing);
    }
  });

  it('matches the packaged worker filename and includes bundled resources', () => {
    const workerName = basename(resolveWorkerPath());
    expect(workerName).toBe(WORKER_FILENAME);
    for (const cpu of ['x64', 'arm64'] as const) {
      const entries = programEntries(cpu);
      expect(entries).toContain(`bin/${workerName}`);
      expect(entries).toContain('resources/builtin-skills/init/SKILL.md');
    }
    const buildWorkerSource = readFileSync(resolve('scripts/build-worker.mjs'), 'utf8');
    expect(buildWorkerSource).toContain(`'server/dist/${workerName}'`);
  });

  it('pins the release public key in both the daemon and the host verifier', () => {
    for (const name of ['bin/abu-server.mjs', 'supervisor/abu-update.mjs']) {
      const bundled = readFileSync(join(program, name), 'utf8');
      expect(bundled).toContain(testRelease.key);
      expect(bundled).toContain(testRelease.cn);
      expect(bundled).toContain(testRelease.global);
      expect(bundled).not.toContain('__ABU_RELEASE_PUBLIC_KEY__');
    }
    expect(programEntries('arm64')).toContain('supervisor/abu-update.mjs');
  });

  it('ships the protocol of its abu-envctl beside it, where the install command puts the installed tools', () => {
    const declared = readFileSync(resolve('server/envctl/protocol.json'), 'utf8');
    const { version } = JSON.parse(declared) as { version: number };
    expect(Number.isSafeInteger(version) && version > 0).toBe(true);
    expect(readFileSync(join(program, 'supervisor/envctl-protocol.json'), 'utf8')).toBe(declared);
    for (const cpu of ['x64', 'arm64'] as const) expect(programEntries(cpu)).toContain('supervisor/envctl-protocol.json');
  });

  it('enters each packaged helper through the installed directory symlink', { timeout: SPAWN_TIMEOUT_MS }, () => {
    const tools = join(stage, 'installed-tools');
    symlinkSync(join(program, 'supervisor'), tools);
    const update = spawnSync(process.execPath, [join(tools, 'abu-update.mjs')], {
      input: Buffer.alloc(1025), encoding: 'utf8',
    });
    expect(update.status, update.stderr).toBe(1);
    expect(update.stderr).toContain('Update request exceeds 1024 bytes');

    const empty = join(stage, 'uninstalled');
    mkdirSync(empty);
    const supervisor = spawnSync(process.execPath, [join(tools, 'abu-supervisor.mjs')], {
      encoding: 'utf8', env: { ...process.env, ABU_INSTALL_DIR: empty, ABU_DATA_DIR: empty },
    });
    expect(supervisor.status, supervisor.stderr).toBe(1);
    expect(supervisor.stderr).toContain(join(empty, 'current'));

    const current = join(stage, 'current');
    symlinkSync(program, current);
    const docker = spawnSync(process.execPath, [join(current, 'bin/abu-docker-update.mjs'), 'unknown'], { encoding: 'utf8' });
    expect(docker.status, docker.stderr).toBe(1);
    expect(docker.stderr).toContain('Unknown Docker update operation');
    const imported = spawnSync(process.execPath, ['--input-type=module', '--eval', 'for (const file of process.argv.slice(1)) await import(file)',
      join(tools, 'abu-update.mjs'), join(tools, 'abu-supervisor.mjs'), join(current, 'bin/abu-docker-update.mjs')], {
      input: Buffer.alloc(1025), encoding: 'utf8',
    });
    expect(imported.status, imported.stderr).toBe(0);
  });

  it('builds the offline release layout and launches bin/abu with ABU_RESOURCE_DIR', { timeout: SPAWN_TIMEOUT_MS }, () => {
    const workerName = basename(resolveWorkerPath());
    expect(existsSync(join(program, 'bin', 'abu'))).toBe(true);
    expect(existsSync(join(program, 'bin', 'abu-server.mjs'))).toBe(true);
    expect(existsSync(join(program, 'bin', workerName))).toBe(true);
    expect(existsSync(join(program, 'resources', 'builtin-skills', 'init', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(program, 'migrations', '0001_init.sql'))).toBe(true);
    expect(existsSync(join(program, 'supervisor', 'abu-supervisor.mjs'))).toBe(true);

    // Run the packaged launcher through a symlink as `/usr/local/bin/abu` does.
    const help = spawnSync(symlinkBin, ['--help'], { encoding: 'utf8' });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('abu daemon');

    // Verify what environment variables the packaged `bin/abu` exports to `bin/abu-server.mjs`.
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
    const result = spawnSync(probeLink, ['daemon'], { encoding: 'utf8', env });
    expect(result.status, result.stderr).toBe(0);
    const captured = JSON.parse(result.stdout) as { argv: string[]; ABU_ADMIN_SOCKET: string; ABU_RESOURCE_DIR: string };
    expect(captured.argv).toEqual(['daemon']);
    expect(captured.ABU_ADMIN_SOCKET).toBe('/run/abu-admin/admin.sock');
    expect(captured.ABU_RESOURCE_DIR).toBe(realpathSync(join(probe, 'resources')));
    expect(existsSync(join(captured.ABU_RESOURCE_DIR, 'builtin-skills'))).toBe(true);

    // Explicit overrides keep working when supplied by the caller.
    const overridden = spawnSync(probeLink, ['daemon'], {
      encoding: 'utf8',
      env: { ...env, ABU_ADMIN_SOCKET: '/custom/admin.sock', ABU_RESOURCE_DIR: '/custom/resources' },
    });
    expect(overridden.status, overridden.stderr).toBe(0);
    expect(JSON.parse(overridden.stdout)).toEqual({
      argv: ['daemon'],
      ABU_ADMIN_SOCKET: '/custom/admin.sock',
      ABU_RESOURCE_DIR: '/custom/resources',
    });
  });

  it('covers every required daemon variable and creates the abu group across all installers', () => {
    const installSh = readFileSync(resolve('server/install/install.sh'), 'utf8');
    const supervisorTs = readFileSync(resolve('server/src/update/supervisor.ts'), 'utf8');
    const dockerfile = readFileSync(resolve('server/docker/server.Dockerfile'), 'utf8');
    const compose = parseYaml(readFileSync(resolve('server/docker/compose.yaml'), 'utf8')) as {
      services: { abu: { environment: Record<string, unknown> } };
    };
    const wslTask = readFileSync(resolve('server/install/wsl/abu-task.ps1'), 'utf8');
    const releaseScript = readFileSync(resolve('scripts/release-server.mjs'), 'utf8');

    // No stale ABU_IMAGE_VERSION references remain in install.sh or compose.yaml.
    expect(installSh).not.toContain('ABU_IMAGE_VERSION');
    expect(Object.keys(compose.services.abu.environment)).not.toContain('ABU_IMAGE_VERSION');

    // Linux systemd (also invoked by macOS Lima and Windows WSL): install.sh + supervisor.ts.
    const serviceSection = installSh.slice(installSh.indexOf('write_service()'));
    const systemdVars = new Set([
      ...[...serviceSection.matchAll(/\b(ABU_[A-Z0-9_]+)=/g)].map((match) => match[1]),
      ...[...supervisorTs.matchAll(/\b(ABU_[A-Z0-9_]+)\s*:/g)].map((match) => match[1]),
    ]);
    for (const requiredVar of REQUIRED_DAEMON_ENV_VARS) {
      expect(systemdVars, `systemd install chain missing ${requiredVar}`).toContain(requiredVar);
    }
    expect(installSh).toContain(`printf '${DAEMON_REQUIRED_ENV.envImageVersion}=%s\\n'`);
    expect(installSh).toContain(`grep '^${DAEMON_REQUIRED_ENV.envImageVersion}='`);
    expect(installSh).toContain(`grep -Eq '^${DAEMON_REQUIRED_ENV.envImageVersion}=`);

    // macOS Lima and Windows WSL delegate installation into Linux install.sh.
    expect(installSh).toContain('lima_as_user shell abu sudo env "ABU_MIRROR=$mirror" sh -s -- --host-checked --no-pair');
    expect(wslTask).toContain('"ABU_INSTALL_SOURCE=$Source"');

    // Docker: compose.yaml environment + bin/abu launcher exported variables.
    const binLauncherSection = releaseScript.slice(
      releaseScript.indexOf("join(program, 'bin/abu')"),
      releaseScript.indexOf('mode: 0o755'),
    );
    const dockerVars = new Set([
      ...Object.keys(compose.services.abu.environment),
      ...[...binLauncherSection.matchAll(/export (ABU_[A-Z0-9_]+)=/g)].map((match) => match[1]),
    ]);
    for (const requiredVar of REQUIRED_DAEMON_ENV_VARS) {
      expect(dockerVars, `Docker install chain missing ${requiredVar}`).toContain(requiredVar);
    }
    expect(dockerfile).toContain('exec abu daemon');

    // Every installation method creates the `abu` system group for the admin socket.
    expect(installSh).toContain('groupadd --system abu');
    expect(dockerfile).toContain('groupadd --system abu');

    // The server the cloud Electron E2E specs start passes every required daemon variable and the current user group.
    const e2eServer = readFileSync(resolve('tests/e2e/cloud/cloudHelpers.ts'), 'utf8');
    for (const requiredVar of REQUIRED_DAEMON_ENV_VARS) {
      expect(e2eServer, `cloudHelpers.ts missing ${requiredVar}`).toContain(requiredVar);
    }
    expect(e2eServer).toContain("'--admin-group'");
  });
});
