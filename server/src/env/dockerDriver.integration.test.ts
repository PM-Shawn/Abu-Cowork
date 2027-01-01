import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { DockerDriver, dockerCreateArgs } from './dockerDriver';
import { environmentLimits } from './driver';

const execFileAsync = promisify(execFile);
const socket = '/var/run/docker.sock';

it('finishes an interrupted skills deletion when removing the conversation directory', async () => {
  await mkdir('.agent', { recursive: true });
  const data = await mkdtemp(resolve('.agent/docker-recovery-'));
  onTestFinished(async () => { await rm(data, { recursive: true, force: true }); });
  const driver = new DockerDriver('runc', 8 * 2 ** 30, false, { volume: 'data' }, socket, data);
  const directory = join(data, 'envs/task');
  const skills = join(directory, 'skills');
  await mkdir(skills, { recursive: true });
  const { dev, ino } = await lstat(skills, { bigint: true });
  await writeFile(join(directory, '.abu-skills-owner'),
    JSON.stringify([null, 'type=volume,src=data,volume-subpath=envs/task/skills', String(dev), String(ino)]));
  await rm(skills, { recursive: true });
  driver.removeConversationDirectory('task');
  expect(await readdir(join(data, 'envs'))).toEqual([]);
});

// Needs a local Docker with the runc runtime; `ABU_TEST_LOCAL_DOCKER=1` says one is there.
it.runIf(process.env.ABU_TEST_LOCAL_DOCKER === '1')(
  'fails at once on an image the server does not have, and leaves no docker process behind', { timeout: 30_000 }, async () => {
    await mkdir('.agent', { recursive: true });
    const data = await mkdtemp(resolve('.agent/docker-pull-'));
    onTestFinished(async () => { await rm(data, { recursive: true, force: true }); });
    const { stdout } = await execFileAsync('docker', ['--host', 'unix://' + socket, 'info', '--format', '{{.MemTotal}}']);
    const total = Number(stdout.trim());
    const driver = new DockerDriver('runc', total, false, { hostDirectory: data }, socket, data);
    const id = `pull-never-${randomUUID()}`;

    const started = performance.now();
    await expect(driver.withProbeDirectories(data, id, () => driver.create(id, {
      workspace: { kind: 'empty', id }, imageVersion: `missing-${randomUUID()}`, imageKind: 'task', limits: environmentLimits(total),
    }))).rejects.toThrow(/No such image/u);
    expect(performance.now() - started).toBeLessThan(10_000);

    const processes = await execFileAsync('ps', ['-axo', 'command']);
    expect(processes.stdout).not.toContain(`--name ${id}`);
    const containers = await execFileAsync('docker', ['--host', 'unix://' + socket, 'container', 'ls', '--all', '--quiet', '--filter', `name=^/${id}$`]);
    expect(containers.stdout.trim()).toBe('');
  });

// `docker run` of the server keeps its data in a named volume, whose empty folders Docker would fill from the image.
it.runIf(process.env.ABU_TEST_LOCAL_DOCKER === '1')(
  'lets a task write in an empty task folder of a named volume', { timeout: 900_000 }, async () => {
    const docker = (...args: string[]) => execFileAsync('docker', ['--host', 'unix://' + socket, ...args], { maxBuffer: 16 * 2 ** 20 });
    await docker('build', '--quiet', '-f', 'tests/e2e/cloud/task-image.Dockerfile', '-t', 'abu-task:e2e', '.');
    const id = `volume-${randomUUID()}`;
    const volume = `abu-test-${id}`;
    await docker('volume', 'create', volume);
    onTestFinished(async () => { await docker('volume', 'rm', volume); });
    const inVolume = (script: string) => docker('run', '--rm', '--network=none', '--user=0:0', '--entrypoint=sh', '-v', `${volume}:/data`, 'abu-task:e2e', '-c', script);
    await inVolume(`install -d -o 1000 -g 1000 -m 2770 /data/workspaces/${id}`);
    const args = dockerCreateArgs(id, 'runc', 'e2e', 'task', { kind: 'empty', id }, 8 * 2 ** 30, false, { volume });
    const mount = args[args.indexOf('--mount') + 1];
    await docker('run', '--rm', '--network=none', '--user=1000:1000', '--entrypoint=sh', '--mount', mount, 'abu-task:e2e', '-c', 'echo written > /workspace/note.txt');
    const { stdout } = await inVolume(`stat -c '%u:%g %a' /data/workspaces/${id}; cat /data/workspaces/${id}/note.txt`);
    expect(stdout).toBe('1000:1000 2770\nwritten\n');
  });

// The image is the E2E task image (`tests/e2e/cloud/task-image.Dockerfile`); Docker's build cache makes repeats fast.
it.runIf(process.env.ABU_TEST_LOCAL_DOCKER === '1')(
  'mounts skills on the first run and immediately after recreating the same environment', { timeout: 900_000 }, async () => {
    await execFileAsync('docker', ['--host', 'unix://' + socket, 'build', '--quiet', '-f', 'tests/e2e/cloud/task-image.Dockerfile', '-t', 'abu-task:e2e', '.'],
      { maxBuffer: 16 * 2 ** 20 });
    await mkdir('.agent', { recursive: true });
    const data = await mkdtemp(resolve('.agent/docker-first-'));
    onTestFinished(async () => { await rm(data, { recursive: true, force: true }); });
    const { stdout } = await execFileAsync('docker', ['--host', 'unix://' + socket, 'info', '--format', '{{.MemTotal}}']);
    const total = Number(stdout.trim());
    const driver = new DockerDriver('runc', total, false, { hostDirectory: data }, socket, data);
    const id = `first-${randomUUID()}`;
    // The task folder comes from the server before an environment exists (`workspaceDirectory`).
    await mkdir(join(data, 'workspaces', id), { recursive: true });

    for (let run = 0; run < 2; run++) {
      const env = await driver.create(id, {
        workspace: { kind: 'empty', id }, imageVersion: 'e2e', imageKind: 'task', limits: environmentLimits(total),
      });
      try {
        const sources = { dataDir: data, resourceDir: process.cwd() };
        await env.refreshSkills(sources);
        const pdf = 'theme-factory/theme-showcase.pdf';
        expect(Buffer.from(await env.file.read({ root: 'skills', path: pdf })))
          .toEqual(await readFile(join(sources.resourceDir, 'builtin-skills', pdf)));
        await env.pause();
        const user = join(data, 'home/.abu/skills/demo');
        await mkdir(user, { recursive: true });
        await writeFile(join(user, 'SKILL.md'), '---\nname: demo\n---\nDemo');
        await writeFile(join(user, 'data'), String(run));
        await env.refreshSkills(sources);
        await env.resume();
        const read = env.exec(['cat', '/opt/abu-skills/demo/data'], { cwd: '/workspace', env: {} });
        expect(await Promise.all([read.exit, text(read.stdout)])).toEqual([0, String(run)]);
        const write = env.exec(['touch', '/opt/abu-skills/new'], { cwd: '/workspace', env: {} });
        expect(await write.exit).not.toBe(0);
        const listing = env.exec(['ls', '-ld', '/opt/abu-skills'], { cwd: '/workspace', env: {} });
        const [code, listed] = await Promise.all([listing.exit, text(listing.stdout)]);
        expect(code).toBe(0);
        expect(listed).toMatch(/^d/u);
      } finally {
        await env.destroy();
      }
    }
  });
