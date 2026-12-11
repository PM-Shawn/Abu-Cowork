import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { DockerDriver } from './dockerDriver';
import { environmentLimits } from './driver';

const execFileAsync = promisify(execFile);
const socket = '/var/run/docker.sock';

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

// The image is the E2E task image (`tests/e2e/cloud/task-image.Dockerfile`); Docker's build cache makes repeats fast.
it.runIf(process.env.ABU_TEST_LOCAL_DOCKER === '1')(
  'creates the first container of a new environment and mounts its skills folder', { timeout: 900_000 }, async () => {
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

    const env = await driver.create(id, {
      workspace: { kind: 'empty', id }, imageVersion: 'e2e', imageKind: 'task', limits: environmentLimits(total),
    });
    onTestFinished(async () => { await env.destroy(); });
    const listing = env.exec(['ls', '-ld', '/opt/abu-skills'], { cwd: '/workspace', env: {} });
    const [code, listed] = await Promise.all([listing.exit, text(listing.stdout)]);
    expect(code).toBe(0);
    expect(listed).toMatch(/^d/u);
  });
