import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertConfinedFile, bundlePrograms, bundleSharp, checkSharp, programEntries, releaseManifest, sharpLockedPackages,
} from '../../../scripts/release-server.mjs';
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
  expect(envctlProtocol).toBe(3);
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
    const { version, examples } = JSON.parse(declared) as { version: number; examples: Record<string, unknown> };
    expect(examples.changed).toMatchObject({ ok: true, status: 'changed', recorded: expect.any(Object) });
    expect(Number.isSafeInteger(version) && version > 0).toBe(true);
    expect(JSON.parse(readFileSync(join(program, 'supervisor/envctl-protocol.json'), 'utf8'))).toEqual({ version });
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

  it.each(['x64', 'arm64'] as const)('lists the sharp addon and libvips of linux-%s among the program files', (cpu) => {
    const sharpVersion = (JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8')) as { packages: Record<string, { version: string }> })
      .packages['node_modules/sharp'].version;
    expect(programEntries(cpu)).toEqual(expect.arrayContaining([
      'node_modules/sharp/package.json', 'node_modules/sharp/dist/index.mjs',
      `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`,
      `node_modules/@img/sharp-libvips-linux-${cpu}/package.json`,
    ]));
    expect(programEntries(cpu).filter(entry => /linux-(x64|arm64)/.test(entry) && !entry.includes(`linux-${cpu}`))).toEqual([]);
  });

  it.each(['x64', 'arm64'] as const)('refuses a release whose sharp lacks the linux-%s addon, or has another build of it', async (cpu) => {
    const target = createScratchDir(`sharp-${cpu}-`);
    const sharpVersion = JSON.parse(readFileSync(resolve('node_modules/sharp/package.json'), 'utf8')).version as string;
    const addon = `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`;
    await expect(checkSharp(target, cpu)).rejects.toThrow('Missing node_modules/sharp/package.json');
    mkdirSync(join(target, 'node_modules/sharp'), { recursive: true });
    writeFileSync(join(target, 'node_modules/sharp/package.json'), readFileSync(resolve('node_modules/sharp/package.json')));
    await expect(checkSharp(target, cpu)).rejects.toThrow(`Missing ${addon}`);
    // The program of this computer is no Linux shared library of either target.
    mkdirSync(join(target, addon, '..'), { recursive: true });
    writeFileSync(join(target, addon), readFileSync(process.execPath).subarray(0, 4096));
    await expect(checkSharp(target, cpu)).rejects.toThrow(`Expected a Linux ${cpu} shared library for ${addon}`);
  });

  it('resolves sharp dependencies including semver from package-lock.json and fetches all of them with sha512 verification', async () => {
    const locked = (JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8')) as {
      packages: Record<string, { version: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>;
    }).packages;
    const resolvedKeys = sharpLockedPackages(locked);
    expect(resolvedKeys).toEqual(expect.arrayContaining([
      'node_modules/sharp',
      'node_modules/detect-libc',
      'node_modules/@img/colour',
    ]));
    expect(resolvedKeys.some((key: string) => key === 'node_modules/semver' || key === 'node_modules/sharp/node_modules/semver')).toBe(true);

    // When semver is hoisted to top-level node_modules, sharpLockedPackages resolves the hoisted entry.
    const hoistedLock = {
      'node_modules/sharp': { version: '0.35.5', dependencies: { '@img/colour': '^1.1.0', 'detect-libc': '^2.1.2', semver: '^7.8.5' } },
      'node_modules/@img/colour': { version: '1.1.0' },
      'node_modules/detect-libc': { version: '2.1.2' },
      'node_modules/semver': { version: '7.8.5' },
    };
    expect(sharpLockedPackages(hoistedLock)).toEqual([
      'node_modules/sharp',
      'node_modules/@img/colour',
      'node_modules/detect-libc',
      'node_modules/semver',
    ]);

    // Build synthetic tarballs for every sharp JS/native package, verify bundleSharp fetches via sha512 and strips sharp/src/build/Release.
    const scratch = createScratchDir('sharp-bundle-');
    const tarballs = new Map<string, { file: string; integrity: string }>();
    const sharpVersion = locked['node_modules/sharp'].version;
    const cpu = 'x64' as const;
    const elf = Buffer.alloc(64);
    elf[0] = 0x7f; elf[1] = 0x45; elf[2] = 0x4c; elf[3] = 0x46;
    elf[4] = 2; elf[5] = 1; elf[6] = 1;
    elf.writeUInt16LE(3, 16);
    elf.writeUInt16LE(0x3e, 18);
    elf.writeUInt32LE(1, 20);

    const makeTarball = (name: string, files: Record<string, Buffer | string>) => {
      const src = join(scratch, `src-${name.replaceAll('/', '-')}`);
      const pkgRoot = join(src, 'package');
      for (const [rel, content] of Object.entries(files)) {
        const dest = join(pkgRoot, rel);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, content);
      }
      const archive = join(scratch, `${name.replaceAll('/', '-')}.tgz`);
      execFileSync('tar', ['-czf', archive, '-C', src, 'package']);
      const integrity = `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
      tarballs.set(`https://example.test/${name}.tgz`, { file: archive, integrity });
      return { resolved: `https://example.test/${name}.tgz`, integrity };
    };

    const syntheticPackages: Record<string, { version: string; resolved: string; integrity: string; dependencies?: Record<string, string> }> = {
      'node_modules/sharp': {
        version: sharpVersion,
        dependencies: { '@img/colour': '^1.1.0', 'detect-libc': '^2.1.2', semver: '^7.8.5' },
        ...makeTarball('sharp', {
          'package.json': JSON.stringify({ name: 'sharp', version: sharpVersion }),
          'dist/index.mjs': 'export default function sharp() {}',
          'src/build/Release/sharp-host.node': elf,
        }),
      },
      'node_modules/@img/colour': {
        version: '1.1.0',
        ...makeTarball('colour', { 'package.json': '{"name":"@img/colour","version":"1.1.0"}' }),
      },
      'node_modules/detect-libc': {
        version: '2.1.2',
        ...makeTarball('detect-libc', { 'package.json': '{"name":"detect-libc","version":"2.1.2"}' }),
      },
      'node_modules/semver': {
        version: '7.8.5',
        ...makeTarball('semver', { 'package.json': '{"name":"semver","version":"7.8.5"}' }),
      },
      [`node_modules/@img/sharp-linux-${cpu}`]: {
        version: sharpVersion,
        ...makeTarball('sharp-linux-x64', {
          'package.json': `{"name":"@img/sharp-linux-${cpu}","version":"${sharpVersion}"}`,
          [`lib/sharp-linux-${cpu}-${sharpVersion}.node`]: elf,
        }),
      },
      [`node_modules/@img/sharp-libvips-linux-${cpu}`]: {
        version: '1.3.4',
        ...makeTarball('sharp-libvips-linux-x64', {
          'package.json': JSON.stringify({ name: `@img/sharp-libvips-linux-${cpu}`, exports: { './binary': './lib/libvips.so' } }),
          'lib/libvips.so': elf,
        }),
      },
    };

    const bundledProgram = join(scratch, 'program');
    const downloadDir = join(scratch, 'dl');
    mkdirSync(bundledProgram, { recursive: true });
    mkdirSync(downloadDir, { recursive: true });
    const download = (url: string, dest: string) => {
      const entry = tarballs.get(url);
      if (!entry) throw new Error(`Unexpected URL ${url}`);
      writeFileSync(dest, readFileSync(entry.file));
    };
    await bundleSharp(bundledProgram, cpu, downloadDir, { packages: syntheticPackages, download });
    expect(existsSync(join(bundledProgram, 'node_modules/semver/package.json'))).toBe(true);
    expect(existsSync(join(bundledProgram, 'node_modules/sharp/src/build/Release'))).toBe(false);

    // Every curl invocation in release-server.mjs restricts redirects to https.
    const releaseScript = readFileSync(resolve('scripts/release-server.mjs'), 'utf8');
    const curlCalls = [...releaseScript.matchAll(/['"]curl['"],\s*\[([^\]]+)\]/g)];
    expect(curlCalls.length).toBeGreaterThan(0);
    for (const match of curlCalls) {
      expect(match[1]).toContain("'--proto-redir', '=https'");
    }
    expect(releaseScript).not.toContain('SHARP_SCRIPTS');
  });

  it('checkSharp refuses binary paths escaping the release directory and any symlink directory on the path', async () => {
    const cpu = 'x64' as const;
    const sharpVersion = (JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8')) as {
      packages: Record<string, { version: string }>;
    }).packages['node_modules/sharp'].version;
    const elf = Buffer.alloc(64);
    elf[0] = 0x7f; elf[1] = 0x45; elf[2] = 0x4c; elf[3] = 0x46;
    elf[4] = 2; elf[5] = 1; elf[6] = 1;
    elf.writeUInt16LE(3, 16);
    elf.writeUInt16LE(0x3e, 18);
    elf.writeUInt32LE(1, 20);

    // 1. exports['./binary'] traversing outside program directory must fail.
    const outerTraversal = createScratchDir('sharp-traversal-');
    const progTraversal = join(outerTraversal, 'program');
    mkdirSync(join(progTraversal, 'node_modules/sharp'), { recursive: true });
    mkdirSync(join(progTraversal, `node_modules/@img/sharp-linux-${cpu}/lib`), { recursive: true });
    mkdirSync(join(progTraversal, `node_modules/@img/sharp-libvips-linux-${cpu}`), { recursive: true });
    writeFileSync(join(progTraversal, 'node_modules/sharp/package.json'), '{"name":"sharp"}');
    writeFileSync(join(progTraversal, `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`), elf);
    writeFileSync(join(outerTraversal, 'outside-libvips.so'), elf);
    writeFileSync(join(progTraversal, `node_modules/@img/sharp-libvips-linux-${cpu}/package.json`), JSON.stringify({
      exports: { './binary': '../../../../outside-libvips.so' },
    }));
    await expect(checkSharp(progTraversal, cpu)).rejects.toThrow();

    // 2. Symlinked parent directory under node_modules must fail.
    const outerSymlink = createScratchDir('sharp-symlink-');
    const progSymlink = join(outerSymlink, 'program');
    const outside = join(outerSymlink, 'outside');
    mkdirSync(join(progSymlink, 'node_modules/sharp'), { recursive: true });
    mkdirSync(join(progSymlink, 'node_modules/@img'), { recursive: true });
    mkdirSync(join(outside, 'addon/lib'), { recursive: true });
    mkdirSync(join(outside, 'vips/lib'), { recursive: true });
    writeFileSync(join(progSymlink, 'node_modules/sharp/package.json'), '{"name":"sharp"}');
    writeFileSync(join(outside, `addon/lib/sharp-linux-${cpu}-${sharpVersion}.node`), elf);
    writeFileSync(join(outside, 'vips/lib/libvips.so'), elf);
    writeFileSync(join(outside, 'vips/package.json'), JSON.stringify({ exports: { './binary': './lib/libvips.so' } }));
    symlinkSync(join(outside, 'addon'), join(progSymlink, `node_modules/@img/sharp-linux-${cpu}`));
    symlinkSync(join(outside, 'vips'), join(progSymlink, `node_modules/@img/sharp-libvips-linux-${cpu}`));
    await expect(checkSharp(progSymlink, cpu)).rejects.toThrow();

    // 3. exports['./binary'] must be a relative path starting with `./`; absolute paths (even inside libvips) and bare relative paths are refused.
    const outerAbs = createScratchDir('sharp-abs-binary-');
    const progAbs = join(outerAbs, 'program');
    const libvipsDir = join(progAbs, `node_modules/@img/sharp-libvips-linux-${cpu}`);
    mkdirSync(join(progAbs, 'node_modules/sharp'), { recursive: true });
    mkdirSync(join(progAbs, `node_modules/@img/sharp-linux-${cpu}/lib`), { recursive: true });
    mkdirSync(join(libvipsDir, 'lib'), { recursive: true });
    writeFileSync(join(progAbs, 'node_modules/sharp/package.json'), '{"name":"sharp"}');
    writeFileSync(join(progAbs, `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`), elf);
    const insideLibvipsSo = join(libvipsDir, 'lib/libvips.so');
    writeFileSync(insideLibvipsSo, elf);
    for (const invalidBinary of [insideLibvipsSo, 'lib/libvips.so', `../sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`]) {
      writeFileSync(join(libvipsDir, 'package.json'), JSON.stringify({ exports: { './binary': invalidBinary } }));
      await expect(checkSharp(progAbs, cpu)).rejects.toThrow(/Invalid exports/);
    }
  });

  it('checkSharp refuses exports["./binary"] containing ".." segments or backslashes on POSIX', async () => {
    const cpu = 'x64' as const;
    const sharpVersion = (JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8')) as {
      packages: Record<string, { version: string }>;
    }).packages['node_modules/sharp'].version;
    const elf = Buffer.alloc(64);
    elf[0] = 0x7f; elf[1] = 0x45; elf[2] = 0x4c; elf[3] = 0x46;
    elf[4] = 2; elf[5] = 1; elf[6] = 1;
    elf.writeUInt16LE(3, 16);
    elf.writeUInt16LE(0x3e, 18);
    elf.writeUInt32LE(1, 20);

    // 1. Any ".." segment inside exports['./binary'] is refused even when lexical normalization stays inside libvips.
    const dotdotRoot = createScratchDir('sharp-dotdot-');
    const progDotdot = join(dotdotRoot, 'program');
    const libvipsDotdot = join(progDotdot, `node_modules/@img/sharp-libvips-linux-${cpu}`);
    const outsideDotdot = join(dotdotRoot, 'outside-dir');
    mkdirSync(join(progDotdot, 'node_modules/sharp'), { recursive: true });
    mkdirSync(join(progDotdot, `node_modules/@img/sharp-linux-${cpu}/lib`), { recursive: true });
    mkdirSync(join(libvipsDotdot, 'lib'), { recursive: true });
    mkdirSync(outsideDotdot, { recursive: true });
    writeFileSync(join(progDotdot, 'node_modules/sharp/package.json'), '{"name":"sharp"}');
    writeFileSync(join(progDotdot, `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`), elf);
    writeFileSync(join(libvipsDotdot, 'lib/libvips.so'), elf);
    if (process.platform !== 'win32') symlinkSync(outsideDotdot, join(libvipsDotdot, 'escape'));

    for (const badBinary of [
      './lib/../lib/libvips.so',
      './escape/../lib/libvips.so',
      `./lib/../../sharp-libvips-linux-${cpu}/lib/libvips.so`,
      // Node reads a package export as a URL, so these name a file other than the literal path.
      './%65scape/libvips.so',
      './lib/libvips.so#x',
      './lib/libvips.so?x',
      './lib/libvips so',
    ]) {
      writeFileSync(join(libvipsDotdot, 'package.json'), JSON.stringify({ exports: { './binary': badBinary } }));
      await expect(checkSharp(progDotdot, cpu), badBinary).rejects.toThrow(/Invalid exports/);
    }

    // 2. On POSIX, a literal backslash in a symlink directory name cannot bypass path confinement.
    if (process.platform !== 'win32') {
      const bsRoot = createScratchDir('sharp-backslash-');
      const progBs = join(bsRoot, 'program');
      const libvipsBs = join(progBs, `node_modules/@img/sharp-libvips-linux-${cpu}`);
      const outsideElf = join(bsRoot, 'outside-elf');
      mkdirSync(join(progBs, 'node_modules/sharp'), { recursive: true });
      mkdirSync(join(progBs, `node_modules/@img/sharp-linux-${cpu}/lib`), { recursive: true });
      mkdirSync(join(libvipsBs, 'lib/evil'), { recursive: true });
      mkdirSync(outsideElf, { recursive: true });
      writeFileSync(join(progBs, 'node_modules/sharp/package.json'), '{"name":"sharp"}');
      writeFileSync(join(progBs, `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`), elf);
      writeFileSync(join(libvipsBs, 'lib/evil/libvips.so'), 'not-even-elf');
      writeFileSync(join(outsideElf, 'libvips.so'), elf);
      symlinkSync(outsideElf, join(libvipsBs, 'lib\\evil'));
      writeFileSync(join(libvipsBs, 'package.json'), JSON.stringify({ exports: { './binary': './lib\\evil/libvips.so' } }));
      await expect(checkSharp(progBs, cpu)).rejects.toThrow(/Invalid exports/);
      expect(() => assertConfinedFile(progBs, `node_modules/@img/sharp-libvips-linux-${cpu}/lib\\evil/libvips.so`, 'libvips'))
        .toThrow(/Invalid relative path/);
    }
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

    // Docker: compose.yaml environment + the image's own variables + bin/abu launcher exported variables.
    const binLauncherSection = releaseScript.slice(
      releaseScript.indexOf("join(program, 'bin/abu')"),
      releaseScript.indexOf('mode: 0o755'),
    );
    const dockerVars = new Set([
      ...Object.keys(compose.services.abu.environment),
      ...[...dockerfile.slice(dockerfile.indexOf('\nENV ')).matchAll(/\b(ABU_[A-Z0-9_]+)=/g)].map((match) => match[1]),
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
