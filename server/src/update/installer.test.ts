import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync, existsSync, symlinkSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const installer = resolve('server/install/install.sh');
const scratch = resolve('.agent');
const directories: string[] = [];

it('sets explicit stop timeouts for the daemon and the services hosting it', () => {
  const script = readFileSync(installer, 'utf8');
  expect(script).toContain("'TimeoutStopSec=150s'");
  expect(readFileSync('server/envctl/abu-envctl.service', 'utf8')).toContain('TimeoutStopSec=150s');
  expect(script).toContain('<key>ExitTimeOut</key><integer>210</integer>');
  expect(readFileSync('server/install/install.ps1', 'utf8')).toContain('<stoptimeout>210 sec</stoptimeout>');
});

function fixture() {
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, 'installer-test-'));
  directories.push(directory);
  return directory;
}

function shell(code: string, ...args: string[]) {
  const source = readFileSync(installer, 'utf8').split('\n').slice(0, -2).join('\n');
  return spawnSync('sh', ['-c', `${source}\nset -eu\n${code}`, 'installer-test', ...args], { encoding: 'utf8' });
}

// Runs the start checks of the server container against a Docker CLI that answers with `info` and one data mount.
/** `custom`: a data directory below a mount other than `/var/lib/abu`, given with `--mount` and a volume subpath. */
function containerEntry(runtime: string, info: unknown, expectedVolume: string, type: string, source: string, explicit: boolean,
  custom?: { mount: string; data: string; subpath: string }) {
  const file = readFileSync('server/docker/server.Dockerfile', 'utf8');
  const entry = file.split("COPY <<'ENTRYPOINT' /usr/local/bin/abu-container\n")[1].split('mkdir -p "$HOME"')[0];
  const target = custom?.mount ?? '/var/lib/abu';
  const inspect = {
    Mounts: [{ Type: type, Source: source, Name: type === 'volume' ? source : '', Destination: target, RW: true }],
    HostConfig: {
      Mounts: custom ? [{ Type: type, Source: source, Target: target, VolumeOptions: { Subpath: custom.subpath } }] : null,
      Binds: explicit && !custom ? [source + ':' + target] : null,
    },
  };
  const script = `docker() {
    case "$1" in
      info) printf '%s' "$TEST_INFO" ;;
      inspect|container) printf '%s' "$TEST_INSPECT" ;;
      *) return 3 ;;
    esac
  }
  ${entry}`;
  return spawnSync('sh', ['-c', script], { encoding: 'utf8', env: {
    ...process.env, ABU_TASK_RUNTIME: runtime, ABU_DATA_VOLUME: expectedVolume, ABU_DATA_DIR: custom?.data ?? target,
    ABU_HOST_DATA_DIR: '', TEST_INSPECT: JSON.stringify(inspect),
    TEST_INFO: JSON.stringify(info),
  } });
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('安装命令', () => {
  it('requires the cached server and staged abu-envctl to match the signed protocol before switching either one', () => {
    const work = fixture();
    const server = join(work, 'version/supervisor');
    const tools = join(work, 'tools');
    mkdirSync(server, { recursive: true });
    mkdirSync(tools);
    writeFileSync(join(work, 'latest.json'), JSON.stringify({ envctlProtocol: 3 }));
    const check = (required: number, staged: number) => {
      writeFileSync(join(server, 'envctl-protocol.json'), JSON.stringify({ version: required }));
      writeFileSync(join(tools, 'envctl-protocol.json'), JSON.stringify({ version: staged }));
      return shell('work=$1; check_envctl_protocol "$work/version" "$work/tools"', work);
    };
    expect(check(3, 3).status).toBe(1);
    writeFileSync(join(tools, 'abu-envctl'), 'helper', { mode: 0o755 });
    expect(check(3, 3).status).toBe(0);
    for (const [required, staged] of [[2, 2], [3, 2], [2, 3]]) {
      expect(check(required, staged).status).toBe(1);
    }
    // No release below protocol 3 is installed, whatever its server and abu-envctl declare.
    writeFileSync(join(work, 'latest.json'), JSON.stringify({ envctlProtocol: 2 }));
    expect(check(2, 2).status).toBe(1);
  });

  it.each([
    { cached: null, incoming: 2, image: false },
    { cached: null, incoming: 2, image: true },
    { cached: 2, incoming: 3, image: true },
    { cached: 3, incoming: 2, image: true },
  ])('leaves the installation unchanged on protocol rejection and retry ($cached, $incoming, image=$image)', ({ cached, incoming, image }) => {
    const root = fixture();
    const pkg = fixture();
    const writeProtocol = (dir: string, version: number) => {
      mkdirSync(join(dir, 'supervisor'), { recursive: true });
      writeFileSync(join(dir, 'supervisor/envctl-protocol.json'), JSON.stringify({ version }));
    };
    writeProtocol(pkg, incoming);
    writeFileSync(join(pkg, 'supervisor/abu-envctl'), 'helper', { mode: 0o755 });
    writeFileSync(join(pkg, 'latest.json'), JSON.stringify({ envctlProtocol: 3 }));
    if (cached !== null) writeProtocol(join(root, 'versions/1.0.0'), cached);
    if (image) mkdirSync(join(root, 'images/v1/task-rootfs'), { recursive: true });
    const inventory = () => readdirSync(root, { recursive: true }).sort();
    const before = inventory();
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = shell(`
        root=$1 package=$2 release_version=1.0.0 image_version=v1 arch=x64
        prepare_work "$root"
        cp "$package/latest.json" "$work/"
        ps() { echo systemd; }
        download() { :; }
        tar() { cp -R "$package/." "$work/program/"; }
        getent() { fail 'unexpected host setup'; }
        install_linux "$root/versions" "$root/images" "$root/host-tools"
      `, root, pkg);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('协议版本与发布清单不符');
      expect(inventory()).toEqual(before);
    }
  });

  it('cleans up only the current work and host tools staging directories on validation failure', () => {
    const root = fixture();
    mkdirSync(join(root, 'host-tools/.install.existing'), { recursive: true });
    const before = readdirSync(root, { recursive: true }).sort();
    const result = shell(`
      prepare_work "$1"
      mkdir -p "$work/program/supervisor"
      stage_tools "$1/host-tools"
    `, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('安装包缺少 runsc');
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });

  it.each([
    ['abu:x:999:998::/var/lib/abu/home:/usr/sbin/nologin', 0],
    ['abu:x:1000:998::/var/lib/abu/home:/usr/sbin/nologin', 1],
    ['abu:x:0:998::/var/lib/abu/home:/usr/sbin/nologin', 1],
    ['abu:x:999:0::/var/lib/abu/home:/usr/sbin/nologin', 1],
    ['abu:x:999:998::/home/abu:/usr/sbin/nologin', 1],
    ['abu:x:999:998::/var/lib/abu/home:/bin/sh', 1],
  ])('checks the existing service account %s', (record, status) => {
    expect(shell('printf "%s\\n" "$1" | check_account_record 998 101 999', record).status).toBe(status);
  });

  it('allows internal Lima links and refuses links outside the private tree', () => {
    const directory = fixture();
    const tree = join(directory, 'lima');
    mkdirSync(join(tree, 'bin'), { recursive: true });
    writeFileSync(join(tree, 'bin', 'limactl'), '', { mode: 0o755 });
    symlinkSync('bin/limactl', join(tree, 'tool'));
    expect(shell('check_lima_tree "$1"', tree).status).toBe(0);
    symlinkSync('..', join(tree, 'outside'));
    expect(shell('check_lima_tree "$1"', tree).stderr).toContain('安装目录外');
  });
  it('refuses a missing guest digest, a non-ELF helper and an unresolved release marker', () => {
    const verify = (expression: string) => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import * as release from './scripts/release-server.mjs'; await ${expression}`, fixture()],
    { encoding: 'utf8' });
    for (const [call, message] of [
      ['release.checkReleaseText("@ABU_DOWNLOAD_CN@", "install.sh")', 'Unresolved placeholder'],
      ['release.prepareGuestImages({images:["x86_64","aarch64"].map(arch => ({arch,location:"https://example.invalid/latest/img"}))})', 'versioned Debian'],
      ['release.validateEnvctl("server/install/install.sh", "x64")', 'ELF executable'],
    ]) {
      const result = verify(call);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
    }
  });

  it('requires exactly one supported minimum macOS version', () => {
    const check = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {supportsMacOS135} from './scripts/release-server.mjs';
      console.log(JSON.stringify(['13.0', '13.5', '13.5.1', '14.0', ''].map(v => supportsMacOS135('    minos ' + v))));
    `], { encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout)).toEqual([true, true, false, false, false]);
  });

  it('verifies both pinned guest images before publishing their mirror locations', () => {
    const assets = fixture();
    const output = fixture();
    const images = [['amd64', 'x86_64'], ['arm64', 'aarch64']].map(([cpu, arch]) => {
      const name = `debian-12-genericcloud-${cpu}-20261130-2678.qcow2`;
      writeFileSync(join(assets, name), cpu);
      return { arch, location: 'https://example.invalid/upstream/' + name, digest: 'sha512:' + createHash('sha512').update(cpu).digest('hex') };
    });
    const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {prepareGuestImages} from './scripts/release-server.mjs';
      const config = { images: JSON.parse(process.argv[1]) };
      await prepareGuestImages(config, process.argv[2], process.argv[3], 'https://example.invalid/release');
      console.log(config.images.map(i => i.location).join('\\n'));
    `, JSON.stringify(images), assets, output], { encoding: 'utf8' });
    const valid = run();
    expect(valid.status, valid.stderr).toBe(0);
    expect(valid.stdout.trim().split('\n')).toEqual(images.map(i => i.location.replace('/upstream/', '/release/')));
    images[1].digest = images[0].digest;
    expect(run().stderr).toContain('Invalid Debian image');
  });

  it('leaves the published manifest intact when a required root filesystem is missing', () => {
    const path = resolve('.agent/release/latest.json');
    const before = existsSync(path) ? readFileSync(path) : null;
    const assets = fixture();
    const keyPath = join(assets, 'release.pem');
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const result = spawnSync(process.execPath, ['scripts/release-server.mjs', '--arch', 'x64', '--envctl', keyPath, '--assets', assets],
      { encoding: 'utf8', env: { ...process.env, ABU_RELEASE_SIGNING_KEY: keyPath, ABU_DOWNLOAD_BASES: 'https://example.invalid/cn,https://example.invalid/global' } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/abu-task-[\d.]+-linux-x64-rootfs/);
    expect(existsSync(path) ? readFileSync(path) : null).toEqual(before);
  });
  it.each([
    ['25.0.5', 'volume', 'abu-data', true, '', false, '25.0.5', undefined],
    ['26.0.0', 'volume', 'anonymous-id', false, '', false, '命名卷', undefined],
    ['26.0.0', 'volume', 'abu-data', true, 'different-volume', false, '命名卷', undefined],
    ['26.0.0', 'volume', 'abu-data', true, 'abu-data', true, '', undefined],
    ['28.5.2', 'bind', '/srv/abu', true, '', true, '', undefined],
    ['28.5.2', 'volume', 'tenant-data', true, 'tenant-data', true, '', { mount: '/srv/sites', data: '/srv/sites/one', subpath: 'tenants' }],
  ] as const)('validates Docker %s and %s %s', (version, type, source, explicit, expectedVolume, accepted, message, custom) => {
    const result = containerEntry('runsc', { ServerVersion: version, CgroupVersion: '2', Runtimes: { runsc: { runtimeArgs: ['--overlay2=none'] } } },
      expectedVolume, type, source, explicit, custom);
    expect(result.status === 0).toBe(accepted);
    expect(result.stderr).toContain(message);
  });
  it.each([
    ['runsc', undefined, false],
    ['runsc', [], false],
    ['runsc', ['--overlay2=root:self'], false],
    ['runsc', ['--overlay2=none', '--overlay2', 'root:self'], false],
    ['runsc', ['--overlay2=root:self', '-overlay2=none'], false],
    ['runsc', ['--debug', '--overlay2=none'], true],
    ['runsc', ['--overlay2=root:self', '--overlay2=none'], true],
    ['runc', undefined, true],
  ] as const)('requires --overlay2=none for %s registered with %j', (runtime, runtimeArgs, accepted) => {
    const registered = { path: '/usr/local/bin/' + runtime, ...(runtimeArgs ? { runtimeArgs } : {}) };
    const result = containerEntry(runtime, { ServerVersion: '28.5.2', CgroupVersion: '2', Runtimes: { [runtime]: registered } },
      'abu-data', 'volume', 'abu-data', true);
    expect(result.status === 0, result.stderr).toBe(accepted);
    if (!accepted) expect(result.stderr).toContain('"runtimeArgs": ["--overlay2=none"]');
  });
  it('rejects an existing directory link and an unexpected directory owner', () => {
    const work = fixture();
    mkdirSync(join(work, 'home'));
    symlinkSync('home', join(work, 'link'));
    const { uid, gid } = statSync(work);
    const check = (name: string, owner: number) => shell(
      'secure_directory "$1" "$2" "$3" "$4" 0750', work, name, String(owner), String(gid));
    expect(check('link', uid).status).not.toBe(0);
    expect(check('home', uid + 1).stderr).toContain('属主');
    expect(check('home', uid).status).toBe(0);
  });

  it.each([
    [0o755, true], [0o1777, true], [0o777, false], [0o775, false],
  ])('refuses before it changes anything when another account can replace the programs: %o', (mode, accepted) => {
    const root = fixture();
    mkdirSync(join(root, 'opt'));
    chmodSync(join(root, 'opt'), mode);
    const result = shell('check_install_paths "$1/opt/abu/versions" "$1/lib/abu/images" "$1/opt/abu/host-tools" 1.0.0 v1', root);
    expect(result.status === 0, result.stderr).toBe(accepted);
    if (!accepted) expect(result.stderr).toContain(`sudo chmod 755 ${join(root, 'opt')}`);
    expect(readdirSync(root, { recursive: true })).toEqual(['opt']);
  });

  it('requires runsc together with every program of its gvisor-bin directory', () => {
    const release = (tools: string) => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {checkGvisor} from './scripts/release-server.mjs'; await checkGvisor(process.argv[1])`, tools], { encoding: 'utf8' });
    const both = (tools: string) => [shell('check_gvisor "$1"', tools), release(tools)];
    const tools = fixture();
    const program = (name: string, mode = 0o755) => {
      writeFileSync(join(tools, name), '');
      chmodSync(join(tools, name), mode);
    };
    program('runsc');
    for (const result of both(tools)) expect(result.stderr).toContain('gvisor-bin');
    mkdirSync(join(tools, 'gvisor-bin'));
    program('gvisor-bin/runsc-fd-parking');
    for (const result of both(tools)) expect(result.stderr).toContain('gvisor_sentry');
    program('gvisor-bin/gvisor_sentry');
    for (const result of both(tools)) expect(result.status, result.stderr).toBe(0);
    for (const [name, mode] of [['gvisor-bin/runsc-fd-parking', 0o644], ['gvisor-bin/gvisor_sentry', 0o775], ['runsc', 0o644]] as const) {
      program(name, mode);
      for (const result of both(tools)) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(name);
      }
      program(name);
    }
    symlinkSync('gvisor_sentry', join(tools, 'gvisor-bin/linked'));
    for (const result of both(tools)) expect(result.stderr).toContain('gvisor-bin/linked');
    rmSync(join(tools, 'gvisor-bin/linked'));
    rmSync(join(tools, 'runsc'));
    for (const result of both(tools)) expect(result.status).not.toBe(0);
    const install = readFileSync(installer, 'utf8');
    expect(install.indexOf('check_gvisor "$staged_tools"')).toBeGreaterThan(install.indexOf('cp -a "$work/program/supervisor/." "$staged_tools/"'));
    expect(install.indexOf('check_gvisor "$staged_tools"')).toBeLessThan(install.indexOf('switch_link "$staged_tools" /opt/abu/installed-tools'));
  });

  it('requires the task image to carry a Linux envd program', () => {
    const work = fixture();
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]);
    writeFileSync(join(work, 'envd'), elf);
    expect(shell('check_envd "$1"', join(work, 'envd')).status).toBe(0);
    writeFileSync(join(work, 'script'), '#!/bin/sh\n');
    expect(shell('check_envd "$1"', join(work, 'script')).stderr).toContain('不是 Linux 程序');
    symlinkSync('envd', join(work, 'link'));
    for (const name of ['link', 'missing', '.']) expect(shell('check_envd "$1"', join(work, name)).stderr).toContain('缺少 envd');

    const archive = (name: string, content?: Buffer) => {
      const tree = join(work, name);
      mkdirSync(join(tree, 'usr/local/bin'), { recursive: true });
      if (content) writeFileSync(join(tree, 'usr/local/bin/envd'), content);
      expect(spawnSync('tar', ['-cf', tree + '.tar', '-C', tree, '.']).status).toBe(0);
      return spawnSync(process.execPath, ['--input-type=module', '-e',
        `import {validateTaskAgent} from './scripts/release-server.mjs'; await validateTaskAgent(process.argv[1], 'x64', process.argv[2])`,
        tree + '.tar', work], { encoding: 'utf8' });
    };
    expect(archive('empty').stderr).toContain('Missing usr/local/bin/envd');
    expect(archive('text', Buffer.from('#!/bin/sh\n')).stderr).toContain('Expected a Linux x64 ELF executable for envd');
    const install = readFileSync(installer, 'utf8');
    expect(install).toContain('install -o root -g root -m 0755 "$work/task-rootfs/usr/local/bin/envd" "$work/envd"');
    expect(install.indexOf('check_envd "$work/task-rootfs/usr/local/bin/envd"')).toBeLessThan(install.indexOf('install -o root -g root -m 0755 "$work/task-rootfs'));
  });

  it('validates every release setting before checking privileges', () => {
    const template = readFileSync(installer, 'utf8');
    const tokens = [...new Set(template.match(/@ABU_[A-Z_]+@/g))];
    for (const missing of tokens) {
      const script = tokens.reduce((source, token) => token === missing ? source : source.replaceAll(token, 'fixture'), template);
      const result = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8' });
      expect(result.stderr).toContain('发布版本');
    }
  });

  it.each([
    ['Linux 处理器', 'Linux 1 3584 37 15 5.14 yes no', '处理器需要至少 2 核，目前 1 核'],
    ['Linux 内存', 'Linux 2 3583 37 15 5.14 yes no', '内存需要至少 3.5 GiB，目前 3583 MiB'],
    ['磁盘总容量', 'Linux 2 3584 36 15 5.14 yes no', '磁盘总容量需要至少 37 GiB，目前 36 GiB'],
    ['磁盘剩余空间', 'Linux 2 3584 37 14 5.14 yes no', '磁盘剩余空间需要至少 15 GiB，目前 14 GiB'],
    ['Linux 内核', 'Linux 2 3584 37 15 5.13.19 yes no', 'Linux 内核需要至少 5.14，目前 5.13.19'],
    ['Linux 内核（发行版后缀）', 'Linux 2 3584 37 15 5.10.0-28-amd64 yes no', 'Linux 内核需要至少 5.14，目前 5.10.0-28-amd64'],
    ['cgroup v2', 'Linux 2 3584 37 15 5.14 no no', '需要 cgroup v2，目前未启用'],
    ['macOS 版本', 'Darwin 2 5632 37 15 13.4 no no', 'macOS 需要至少 13.5，目前 13.4'],
    ['macOS 宿主内存', 'Darwin 2 5631 37 15 13.5 no no', '内存需要至少 5.5 GiB，目前 5631 MiB'],
  ])('拒绝不满足要求的%s', (_name, args, message) => {
    const result = shell('check_hardware "$@"', ...args.split(' '));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it('restarts the server 5 seconds after a failure and stops restarting after 5 starts in 10 minutes', () => {
    const work = fixture();
    // `install` would copy the unit into /etc/systemd/system.
    expect(shell('install() { :; }; work="$1"; image_version=test; write_service', work).status).toBe(0);
    const unit = readFileSync(join(work, 'abu.service'), 'utf8').split('\n');
    const service = unit.indexOf('[Service]');
    const unitSection = unit.slice(unit.indexOf('[Unit]'), service);
    const serviceSection = unit.slice(service, unit.indexOf('[Install]'));
    expect(serviceSection).toEqual(expect.arrayContaining(['Restart=on-failure', 'RestartSec=5s']));
    expect(unitSection).toEqual(expect.arrayContaining(['StartLimitIntervalSec=600', 'StartLimitBurst=5']));
  });

  it('clears the start count of both services before an installation or an update starts them', () => {
    const work = fixture();
    const result = shell('calls="$1/calls"; systemctl() { printf "%s\\n" "$*" >> "$calls"; }; start_services', work);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(work, 'calls'), 'utf8').split('\n').filter(Boolean))
      .toEqual(['reset-failed abu.service abu-envctl.service', 'restart abu-envctl.service abu.service']);
    // The installation and the update of an installed server start the services this way.
    const script = readFileSync(installer, 'utf8');
    expect(script).toContain('if ! start_services; then');
    expect(script.match(/systemctl (re)?start (abu-envctl|abu\.service)/gu)).toEqual(['systemctl restart abu-envctl']);
  });

  it.each([
    ['ext4', 'rw,relatime', 'has_journal extent', true],
    ['btrfs', 'rw,relatime', '', true],
    ['ext4', 'rw,relatime,prjquota', '', false],
    ['xfs', 'rw,pquota', '', false],
  ])('说明 %s（%s）的数据目录能否给每个任务单独限制磁盘用量', (filesystem, options, features, unavailable) => {
    const result = shell(`fs_type=$1 mount_options=$2 fs_features=$3
    findmnt() {
      case "$*" in *FSTYPE*) echo "$fs_type" ;; *OPTIONS*) echo "$mount_options" ;; *TARGET*) echo /var/lib/abu ;; *SOURCE*) echo /dev/vda1 ;; esac
    }
    tune2fs() { printf 'Filesystem features:      %s\\n' "$fs_features"; }
    mount() { echo unexpected mount; }
    enable_project_quota`, filesystem, options, features);
    expect(result.status).toBe(0);
    expect(result.stdout.includes('无法给每个任务单独限制磁盘用量')).toBe(unavailable);
    expect(result.stdout).not.toContain('unexpected mount');
  });

  it('服务器服务不带任何能力，只能写数据目录和管理连接目录', () => {
    const directory = fixture();
    const result = shell(`work=$1 mirror=global image_version=image-1
    install() { [ "$1" = -d ] || : ; }
    write_service
    cat "$work/abu.service"`, directory);
    expect(result.status, result.stderr).toBe(0);
    const unit = result.stdout.split('\n');
    const service = unit.slice(unit.indexOf('[Service]'), unit.indexOf('[Install]'));
    expect(service.filter(line => /Capabilit|SETPRIV/u.test(line))).toEqual([]);
    expect(service).toEqual(expect.arrayContaining([
      'User=abu', 'ProtectSystem=strict', 'ReadWritePaths=/var/lib/abu /run/abu-admin', 'ProtectHome=true', 'PrivateTmp=true',
    ]));
    // The admin socket's directory is the one the daemon creates its socket in.
    expect(service).toContain('RuntimeDirectory=abu-admin');
    expect(service.join('\n')).toContain('ABU_ADMIN_SOCKET=/run/abu-admin/admin.sock');
    expect(service.join('\n')).toContain('HOME=/var/lib/abu/home');
    expect(readFileSync(installer, 'utf8')).not.toMatch(/setpriv/u);
  });

  it('接受最低配置及已经过宿主内存检查的 Linux', () => {
    expect(shell('check_hardware Linux 2 3584 37 15 5.14 yes no').status).toBe(0);
    expect(shell('check_hardware Linux 2 3584 37 15 5.14.0-427.el9.x86_64 yes no').status).toBe(0);
    expect(shell('check_hardware Linux 2 3000 37 15 6.1 yes yes').status).toBe(0);
    expect(shell('check_hardware Darwin 2 5632 37 15 13.5 no no').status).toBe(0);
  });

  it('截断下载时不会执行任何安装代码', () => {
    const marker = join(fixture(), 'started');
    const source = readFileSync(installer, 'utf8')
      .replace(/@ABU_[A-Z_]+@/g, 'fixture')
      .replace('  [ "$(id -u)"', '  touch "$ABU_TEST_MARKER"\n  exit 0\n  [ "$(id -u)"');
    expect(source).toContain('touch "$ABU_TEST_MARKER"');
    expect(source).toMatch(/\nmain "\$@" 'ABU_INSTALL_COMPLETE'\n$/);
    const call = source.lastIndexOf('\nmain "$@"') + 1;
    for (const end of [source.indexOf('touch'), call, call + 4, call + 9, source.length - 2]) {
      spawnSync('sh', ['-s'], { input: source.slice(0, end), env: { ...process.env, ABU_TEST_MARKER: marker } });
      expect(existsSync(marker)).toBe(false);
    }
    const complete = spawnSync('sh', ['-s'], { input: source, env: { ...process.env, ABU_TEST_MARKER: marker } });
    expect(complete.status).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  it.each(['first install', 'same version', 'upgrade'])('checks the selected server and the new envctl against the signed protocol on %s', scenario => {
    const work = fixture();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const version = join(work, 'versions', '2.0.0');
    const program = join(work, 'program');
    const selected = scenario === 'same version' ? version : program;
    const tools = join(program, 'supervisor');
    const marker = (dir: string, value: number) => {
      mkdirSync(join(dir, 'supervisor'), { recursive: true });
      writeFileSync(join(dir, 'supervisor', 'envctl-protocol.json'), JSON.stringify({ version: value }));
    };
    if (scenario !== 'first install') {
      const current = scenario === 'same version' ? version : join(work, 'versions', '1.0.0');
      marker(current, 2);
      symlinkSync(current, join(work, 'current'));
    }
    marker(program, 3);
    writeFileSync(join(tools, 'abu-envctl'), `#!/bin/sh
      [ "$1" = --protocol-version ] || exit 2
      printf '%s\\n' "$report"
    `, { mode: 0o755 });
    const check = (protocol: unknown, report: string) => {
      const manifest = JSON.stringify({ version: '2.0.0', envctlProtocol: protocol });
      writeFileSync(join(work, 'latest.json'), manifest);
      writeFileSync(join(work, 'latest.json.sig'), sign(null, Buffer.from(manifest), privateKey));
      return shell(`work=$1 public_key=$2 version_dir=$3 staged_tools=$4
        export report=$5
        runuser() { shift 3; "$@"; }
        verify_manifest "$work"
        check_envctl_protocol "$version_dir" "$staged_tools"
        check_envctl_report "$staged_tools"`, work, key, version, tools, report);
    };
    const rejected = (protocol: unknown, report: string) => {
      const result = check(protocol, report);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('协议');
    };
    marker(selected, 2);
    rejected(3, '3');
    marker(selected, 3);
    rejected(2, '3');
    rejected(3, '2');
    expect(check(3, '3').status).toBe(0);
    if (scenario === 'same version') {
      marker(program, 2);
      rejected(3, '3');
    } else if (scenario === 'first install') {
      rejected('3', '3');
      rejected(undefined, '3');
      rejected(3, '3\n2');
      rmSync(join(tools, 'abu-envctl'));
      const missing = check(3, '3');
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('安装包缺少可执行的 abu-envctl');
    }
  });

  it.each(['copy failure', 'interrupted switch', 'completed switch'])('cleans only unselected legacy tools after %s', phase => {
    const root = fixture();
    const host = join(root, 'host-tools');
    mkdirSync(join(host, 'stage'), { recursive: true });
    mkdirSync(join(root, 'work'));
    if (phase !== 'copy failure') {
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/abu-envctl'), 'previous');
    }
    const lines = readFileSync(installer, 'utf8').split('\n');
    const start = lines.findIndex(line => line.includes('legacy=$(mktemp'));
    const end = lines.findIndex((line, index) => index > start && line.trim() === 'fi');
    const result = shell(`root=$1 phase=$2 work=$1/work staged_tools=$1/host-tools/stage tools_dir=$1/host-tools install_dir=$1
      trap 'cleanup_install "$root/installed-tools"' EXIT
      mktemp() { command mktemp -d "$root/host-tools/.previous.XXXXXXXX"; }
      cp() { command cp -a "$root/bin/." "$legacy/"; }
      switch_link() {
        ln -s "$1" "$root/installed-tools"
        if [ "$phase" = 'interrupted switch' ]; then exit 23; fi
      }
      ${lines.slice(start, end).join('\n')}
      test -z "$legacy"`, root, phase);
    expect(existsSync(join(root, 'work'))).toBe(false);
    if (phase === 'copy failure') {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('cp:');
      expect(readdirSync(host)).toEqual([]);
    } else {
      expect(result.status, result.stderr).toBe(phase === 'interrupted switch' ? 23 : 0);
      expect(readdirSync(host)).toEqual([expect.stringMatching(/^\.previous\./)]);
      expect(readFileSync(join(root, 'installed-tools/abu-envctl'), 'utf8')).toBe('previous');
    }
  });

  it.each(['first', 'same', 'upgrade'])('cleans unselected tools after protocol rejection on %s install', scenario => {
    const root = fixture();
    const host = join(root, 'host-tools');
    const work = join(root, 'work');
    const version = join(root, 'versions/2');
    const old = scenario === 'same' ? version : join(root, 'versions/1');
    mkdirSync(host);
    if (scenario !== 'first') {
      mkdirSync(join(old, 'supervisor'), { recursive: true });
      writeFileSync(join(old, 'supervisor/envctl-protocol.json'), '{"version":2}');
      for (const link of ['installed-tools', 'current']) symlinkSync(old, join(root, link));
    }
    const lines = readFileSync(installer, 'utf8').split('\n');
    const trap = lines.find(line => line.includes('trap ') && line.endsWith(' EXIT'));
    const staged = lines.findIndex(line => line.trim() === 'stage_tools "$tools_dir"');
    const stage = lines.slice(staged, lines.findIndex((line, index) => index > staged && line.trim() === 'check_envctl_report "$staged_tools"') + 1);
    expect(stage).toHaveLength(2);
    for (const protocol of [2, 2, 3]) {
      const tools = join(work, 'program/supervisor');
      mkdirSync(join(tools, 'gvisor-bin'), { recursive: true });
      writeFileSync(join(work, 'latest.json'), JSON.stringify({ envctlProtocol: protocol }));
      writeFileSync(join(tools, 'envctl-protocol.json'), '{"version":3}');
      for (const file of ['runsc', 'gvisor-bin/gvisor_sentry', 'abu-envctl']) {
        writeFileSync(join(tools, file), '#!/bin/sh\necho 3\n', { mode: 0o755 });
      }
      const result = shell(`work=$1 version_dir=$2 host=$3 tools_dir=$3
        runuser() { shift 3; "$@"; }
        mktemp() { command mktemp -d "$host/.install.XXXXXXXX"; }
        ${trap}
        ${stage.join('\n')}`, work, version, host);
      expect(result.status, result.stderr).toBe(protocol === 2 ? 1 : 0);
      if (protocol === 2) expect(result.stderr).toContain('协议');
      expect(existsSync(work)).toBe(false);
      expect(readdirSync(host)).toEqual([]);
      for (const link of ['installed-tools', 'current']) {
        if (scenario === 'first') expect(existsSync(join(root, link))).toBe(false);
        else expect(readlinkSync(join(root, link))).toBe(old);
      }
    }
  });

  it('checks the protocol before publishing the version directory or changing a service link', () => {
    const script = readFileSync(installer, 'utf8');
    const files = script.indexOf('check_envctl_protocol "$version_dir" "$work/program/supervisor"');
    const staged = script.indexOf('stage_tools "$tools_dir"');
    const check = script.indexOf('check_envctl_report "$staged_tools"', staged);
    expect(files).toBeGreaterThan(0);
    expect(files).toBeLessThan(script.indexOf('getent group abu > /dev/null || groupadd'));
    expect(staged).toBeGreaterThan(script.indexOf('cp -a "$work/program/supervisor/." "$staged_tools/"'));
    expect(check).toBeGreaterThan(staged);
    expect(check).toBeLessThan(script.indexOf('mv -T "$staged_version" "$version_dir"'));
    expect(check).toBeLessThan(script.indexOf('switch_link '));
  });

  it('验证签名及下载文件，并拒绝签名错误和 sha256 不符', () => {
    const directory = fixture();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const payload = 'Abu';
    const name = 'test.tar.zst';
    const manifest = JSON.stringify({ version: '1.0.0', files: { [name]: {
      size: payload.length, sha256: createHash('sha256').update(payload).digest('hex'), version: '1.0.0',
    } } });
    writeFileSync(join(directory, 'latest.json'), manifest);
    writeFileSync(join(directory, 'latest.json.sig'), sign(null, Buffer.from(manifest), privateKey));
    writeFileSync(join(directory, name), payload);
    const verify = () => shell('work="$1"; public_key="$2"; verify_manifest "$work"; verify_file "$work/$3" "$3"', directory, key, name);
    expect(verify().status).toBe(0);
    writeFileSync(join(directory, name), 'Bad');
    expect(verify().stderr).toContain('SHA-256 校验失败');
    writeFileSync(join(directory, 'latest.json'), `${manifest}\n`);
    expect(verify().stderr).toContain('签名验证失败');
  });

  it('refuses symbolic links across installation and data directories without touching link targets', () => {
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]);
    for (const linked of [
      'opt',
      'opt/abu',
      'opt/abu/bin',
      'opt/abu/versions',
      'opt/abu/host-tools',
      'opt/abu/versions/1.0.0',
      'var',
      'var/lib',
      'var/lib/abu',
      'var/lib/abu/images',
      'var/lib/abu/envs',
      'var/lib/abu/home',
      'var/lib/abu/update',
      'var/lib/abu/workspaces',
      'var/lib/abu/cloud-folders',
      'var/lib/abu/images/v1',
      'var/lib/abu/images/v1/envd',
    ]) {
      const root = fixture();
      const outside = fixture();
      const pkg = fixture();
      const workParent = fixture();
      mkdirSync(join(pkg, 'supervisor/gvisor-bin'), { recursive: true });
      writeFileSync(join(pkg, 'supervisor/envctl-protocol.json'), JSON.stringify({ version: 3 }));
      writeFileSync(join(pkg, 'supervisor/abu-envctl'), 'helper', { mode: 0o755 });
      writeFileSync(join(pkg, 'supervisor/runsc'), 'runsc', { mode: 0o755 });
      writeFileSync(join(pkg, 'supervisor/gvisor-bin/gvisor_sentry'), 'sentry', { mode: 0o755 });
      mkdirSync(join(pkg, 'task-rootfs/usr/local/bin'), { recursive: true });
      writeFileSync(join(pkg, 'task-rootfs/usr/local/bin/envd'), elf, { mode: 0o755 });
      writeFileSync(join(pkg, 'latest.json'), JSON.stringify({ envctlProtocol: 3 }));

      const linkPath = join(root, linked);
      mkdirSync(join(linkPath, '..'), { recursive: true });
      if (linked.endsWith('/envd')) {
        const targetFile = join(outside, 'external-envd');
        writeFileSync(targetFile, 'keep');
        symlinkSync(targetFile, linkPath);
      } else {
        const targetDir = join(outside, 'external-dir');
        mkdirSync(targetDir, { recursive: true });
        symlinkSync(targetDir, linkPath);
      }

      const beforeRoot = readdirSync(root, { recursive: true }).sort();
      const beforeOutside = readdirSync(outside, { recursive: true }).sort();
      const { uid, gid } = statSync(root);
      const realSecureFn = readFileSync(installer, 'utf8')
        .split('\nsecure_directory() {\n')[1]
        .split('\n}\n')[0];
      const result = shell(`
        root=$1 package=$2 work_base=$3 test_uid=$4 test_gid=$5 release_version=1.0.0 image_version=v1 arch=x64
        prepare_work "$work_base"
        cp "$package/latest.json" "$work/"
        ps() { echo systemd; }
        download() { :; }
        tar() {
          case "$3" in
            *abu-server-*) cp -R "$package/supervisor" "$work/program/" ;;
            *abu-task-*) cp -R "$package/task-rootfs/." "$work/task-rootfs/" ;;
          esac
        }
        getent() { :; }
        groupadd() { :; }
        useradd() { :; }
        id() {
          if [ "$1" = -u ]; then echo "$test_uid"; elif [ "$1" = -g ]; then echo "$test_gid"; else /usr/bin/id "$@"; fi
        }
        check_account() { :; }
        chown() { :; }
        findmnt() { echo btrfs; }
        mv() {
          while [ "$#" -gt 0 ]; do
            case "$1" in -T|-Tf|-f) shift ;; *) break ;; esac
          done
          orig_count=$#
          for arg in "$@"; do
            case "$arg" in
              /opt/abu*|/var/lib/abu*|/etc/*|/usr/*) arg="$root$arg" ;;
            esac
            set -- "$@" "$arg"
          done
          shift "$orig_count"
          /bin/mv "$@"
        }
        install() {
          orig_count=$#
          skip_next=no
          for arg in "$@"; do
            if [ "$skip_next" = yes ]; then skip_next=no; continue; fi
            case "$arg" in
              -o|-g) skip_next=yes; continue ;;
              /opt/abu*|/var/lib/abu*|/etc/*|/usr/*)
                mkdir -p "$(dirname "$root$arg")"
                arg="$root$arg"
                ;;
            esac
            set -- "$@" "$arg"
          done
          shift "$orig_count"
          /usr/bin/install "$@"
        }
        real_secure_directory() {
${realSecureFn}
        }
        secure_directory() {
          p=$1 n=$2 u=$3 g=$4 m=$5
          case "$p" in /opt*|/var/lib*) p="$root$p" ;; esac
          [ "$u" != 0 ] || u=$test_uid
          [ "$g" != 0 ] || g=$test_gid
          if [ "$#" -ge 6 ]; then
            real_secure_directory "$p" "$n" "$u" "$g" "$m" "$6"
          else
            real_secure_directory "$p" "$n" "$u" "$g" "$m"
          fi
        }
        systemctl() { :; }
        switch_link() { :; }
        start_services() { return 0; }
        abu() { echo '{"devices":1}'; }
        install_linux "$root/opt/abu/versions" "$root/var/lib/abu/images" "$root/opt/abu/host-tools"
      `, root, pkg, workParent, String(uid), String(gid));

      expect(result.status, `${linked}: ${result.stderr}`).not.toBe(0);
      expect(readdirSync(root, { recursive: true }).sort(), linked).toEqual(beforeRoot);
      expect(readdirSync(outside, { recursive: true }).sort(), linked).toEqual(beforeOutside);
    }
  });

  it.each([
    'non-systemd',
    'update-pending',
    'update-pending-same-version',
    'update-activating',
    'dangling-current',
    'outside-current',
    'symlink-version-current',
    'non-link-current',
    'missing-old-image-env',
    'protocol-mismatch',
    'missing-envd',
    'invalid-account',
    'missing-runsc-fresh',
    'missing-runsc-existing',
    'fail-after-creating-dirs-fresh',
    'fail-after-creating-dirs-existing',
    'fail-after-backfilling-envd',
    'fail-before-activation-without-old-image-env',
  ] as const)('keeps directory inventory unchanged and avoids overwriting host binaries on early exit (%s)', (exitPoint) => {
    const root = fixture();
    const outside = fixture();
    const pkg = fixture();
    const workParent = fixture();
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]);

    const fresh = exitPoint === 'missing-runsc-fresh' || exitPoint === 'fail-after-creating-dirs-fresh';
    const installDir = join(root, 'opt/abu');
    const dataDir = join(root, 'var/lib/abu');
    const versionsDir = join(installDir, 'versions');
    const toolsDir = join(installDir, 'host-tools');
    const imagesDir = join(dataDir, 'images');

    mkdirSync(join(root, 'opt'), { recursive: true });
    mkdirSync(join(root, 'var/lib'), { recursive: true });

    if (!fresh) {
      mkdirSync(join(installDir, 'bin'), { recursive: true });
      mkdirSync(join(versionsDir, '0.9.0/supervisor'), { recursive: true });
      mkdirSync(join(toolsDir, '.install.ACTIVE'), { recursive: true });
      mkdirSync(join(imagesDir, 'v1/task-rootfs'), { recursive: true });
      mkdirSync(join(dataDir, 'update'), { recursive: true });
      mkdirSync(join(dataDir, 'workspaces/conv-1'), { recursive: true });
      writeFileSync(join(installDir, 'bin/node'), 'running-node', { mode: 0o755 });
      writeFileSync(join(installDir, 'bin/abu-supervisor.mjs'), 'running-supervisor', { mode: 0o755 });
      writeFileSync(join(versionsDir, '0.9.0/supervisor/envctl-protocol.json'), JSON.stringify({ version: 3 }));
      if (exitPoint !== 'missing-old-image-env' && exitPoint !== 'fail-before-activation-without-old-image-env') {
        writeFileSync(join(versionsDir, '0.9.0/image.env'), 'ABU_ENV_IMAGE_VERSION=v1\n');
      }
      symlinkSync(join(toolsDir, '.install.ACTIVE'), join(installDir, 'installed-tools'));
      if (exitPoint === 'dangling-current') {
        symlinkSync(join(versionsDir, 'missing'), join(installDir, 'current'));
      } else if (exitPoint === 'outside-current') {
        mkdirSync(join(outside, '0.9.0'), { recursive: true });
        symlinkSync(join(outside, '0.9.0'), join(installDir, 'current'));
      } else if (exitPoint === 'symlink-version-current') {
        mkdirSync(join(outside, 'linked-ver'), { recursive: true });
        symlinkSync(join(outside, 'linked-ver'), join(versionsDir, '0.8.0'));
        symlinkSync(join(versionsDir, '0.8.0'), join(installDir, 'current'));
      } else if (exitPoint === 'non-link-current') {
        mkdirSync(join(installDir, 'current'), { recursive: true });
      } else {
        symlinkSync(join(versionsDir, '0.9.0'), join(installDir, 'current'));
      }
      writeFileSync(join(dataDir, 'workspaces/conv-1/notes.txt'), 'kept');
    }

    if (exitPoint === 'update-pending' || exitPoint === 'update-pending-same-version') {
      writeFileSync(join(dataDir, 'update/pending'), '');
    }
    if (exitPoint === 'update-activating') {
      writeFileSync(join(dataDir, 'update/activating'), JSON.stringify({ from: '0.9.0', to: '1.0.0' }));
    }

    const releaseVersion = exitPoint === 'update-pending-same-version' ? '0.9.0' : '1.0.0';
    const imageVersion = exitPoint === 'fail-after-backfilling-envd' ? 'v1' : 'v2';
    const protocolVersion = exitPoint === 'protocol-mismatch' ? 2 : 3;
    mkdirSync(join(pkg, 'supervisor/gvisor-bin'), { recursive: true });
    mkdirSync(join(pkg, 'node/bin'), { recursive: true });
    writeFileSync(join(pkg, 'node/bin/node'), 'new-node', { mode: 0o755 });
    writeFileSync(join(pkg, 'supervisor/abu-supervisor.mjs'), 'new-supervisor', { mode: 0o755 });
    writeFileSync(join(pkg, 'supervisor/abu-envctl.service'), '[Unit]\n', { mode: 0o644 });
    writeFileSync(join(pkg, 'supervisor/envctl-protocol.json'), JSON.stringify({ version: protocolVersion }));
    writeFileSync(join(pkg, 'supervisor/abu-envctl'), 'helper', { mode: 0o755 });
    if (exitPoint !== 'missing-runsc-fresh' && exitPoint !== 'missing-runsc-existing') {
      writeFileSync(join(pkg, 'supervisor/runsc'), 'runsc', { mode: 0o755 });
      writeFileSync(join(pkg, 'supervisor/gvisor-bin/gvisor_sentry'), 'sentry', { mode: 0o755 });
    }
    mkdirSync(join(pkg, 'task-rootfs/usr/local/bin'), { recursive: true });
    mkdirSync(join(pkg, 'connector-rootfs'), { recursive: true });
    if (exitPoint !== 'missing-envd') {
      writeFileSync(join(pkg, 'task-rootfs/usr/local/bin/envd'), elf, { mode: 0o755 });
    }
    writeFileSync(join(pkg, 'latest.json'), JSON.stringify({ envctlProtocol: 3 }));

    const before = readdirSync(root, { recursive: true }).sort();
    const { uid, gid } = statSync(root);

    const realSecureFn = readFileSync(installer, 'utf8')
      .split('\nsecure_directory() {\n')[1]
      .split('\n}\n')[0];
    const result = shell(`
      root=$1 package=$2 work_base=$3 rel=$4 img=$5 mode=$6 test_uid=$7 test_gid=$8
      release_version=$rel image_version=$img arch=x64
      prepare_work "$work_base"
      cp "$package/latest.json" "$work/"
      show_pair=no
      ps() {
        if [ "$mode" = non-systemd ]; then echo init; else echo systemd; fi
      }
      download() { :; }
      tar() {
        case "$3" in
          *abu-server-*) cp -R "$package/supervisor" "$package/node" "$work/program/" ;;
          *abu-task-*) cp -R "$package/task-rootfs/." "$work/task-rootfs/" ;;
          *abu-connector-*) cp -R "$package/connector-rootfs/." "$work/connector-rootfs/" ;;
        esac
      }
      systemctl() {
        if [ "$1" = show ]; then
          if [ "$mode" = missing-old-image-env ]; then echo 'PATH=/usr/bin'; else echo 'ABU_ENV_IMAGE_VERSION=v1'; fi
          return 0
        fi
        return 0
      }
      getent() { :; }
      groupadd() { :; }
      useradd() { :; }
      id() {
        if [ "$1" = -u ]; then echo "$test_uid"; elif [ "$1" = -g ]; then echo "$test_gid"; else /usr/bin/id "$@"; fi
      }
      check_account() {
        [ "$mode" != invalid-account ] || fail 'invalid account'
      }
      chown() { :; }
      findmnt() {
        case "$mode" in
          fail-after-creating-dirs-*|fail-after-backfilling-envd|fail-before-activation-without-old-image-env)
            fail 'simulated failure before link activation'
            ;;
        esac
        echo btrfs
      }
      mv() {
        while [ "$#" -gt 0 ]; do
          case "$1" in -T|-Tf|-f) shift ;; *) break ;; esac
        done
        orig_count=$#
        for arg in "$@"; do
          case "$arg" in
            /opt/abu*|/var/lib/abu*|/etc/*|/usr/*) arg="$root$arg" ;;
          esac
          set -- "$@" "$arg"
        done
        shift "$orig_count"
        /bin/mv "$@"
      }
      install() {
        is_dir=no
        for check_arg in "$@"; do [ "$check_arg" != -d ] || is_dir=yes; done
        orig_count=$#
        skip_next=no
        for arg in "$@"; do
          if [ "$skip_next" = yes ]; then skip_next=no; continue; fi
          case "$arg" in
            -o|-g) skip_next=yes; continue ;;
            /opt/abu*|/var/lib/abu*|/etc/*|/usr/*)
              if [ "$is_dir" = no ]; then mkdir -p "$(dirname "$root$arg")"; fi
              arg="$root$arg"
              ;;
          esac
          set -- "$@" "$arg"
        done
        shift "$orig_count"
        /usr/bin/install "$@"
      }
      real_secure_directory() {
${realSecureFn}
      }
      secure_directory() {
        p=$1 n=$2 u=$3 g=$4 m=$5
        case "$p" in /opt*|/var/lib*) p="$root$p" ;; esac
        [ "$u" != 0 ] || u=$test_uid
        [ "$g" != 0 ] || g=$test_gid
        if [ "$#" -ge 6 ]; then
          real_secure_directory "$p" "$n" "$u" "$g" "$m" "$6"
        else
          real_secure_directory "$p" "$n" "$u" "$g" "$m"
        fi
      }
      switch_link() { :; }
      start_services() { return 0; }
      abu() { :; }
      install_linux "$root/opt/abu/versions" "$root/var/lib/abu/images" "$root/opt/abu/host-tools"
    `, root, pkg, workParent, releaseVersion, imageVersion, exitPoint, String(uid), String(gid));

    expect(result.status).toBe(1);
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
    if (!fresh) {
      expect(readFileSync(join(installDir, 'bin/node'), 'utf8')).toBe('running-node');
      expect(readFileSync(join(installDir, 'bin/abu-supervisor.mjs'), 'utf8')).toBe('running-supervisor');
      expect(readFileSync(join(dataDir, 'workspaces/conv-1/notes.txt'), 'utf8')).toBe('kept');
    }
  });
});
