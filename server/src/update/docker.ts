import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { ContainerImages } from './check';
import { markActivated, restoreSnapshotData, syncFile, versionId } from './install';

const socket = '/var/run/docker.sock';
const program = '/opt/abu/current/bin/abu-docker-update.mjs';
const exec = promisify(execFile);
type Policy = { Name: string; MaximumRetryCount: number };
type Network = { IPAMConfig?: unknown; Links?: string[]; Aliases?: string[]; DriverOpts?: unknown; MacAddress?: string };
export type Container = {
  Id: string; Name: string; Image: string;
  Config: { Hostname: string; Env: string[]; User?: string; Labels: Record<string, string>; [key: string]: unknown };
  HostConfig: { RestartPolicy: Policy; AutoRemove?: boolean; [key: string]: unknown };
  NetworkSettings: { Networks: Record<string, Network> };
  State: { Status: string; Running: boolean; StartedAt: string };
};
export type DockerUpdateJob = { id: string; old: string; name: string; from: string; to: string; image: string; imageVersion: string; dataDir: string; policy: Policy };
type Job = DockerUpdateJob;

function engine<T>(method: string, path: string, body?: unknown, allowMissing = false): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, reject) => {
    const req = request({ socketPath: socket, method, path, headers: payload
      ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, res => {
      const chunks: Buffer[] = [];
      res.on('error', reject).on('data', chunk => chunks.push(chunk)).once('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (allowMissing && res.statusCode === 404) return done(undefined as T);
        if (!res.statusCode || res.statusCode >= 400) return reject(new Error('Docker ' + method + ' ' + path + ': ' + text));
        done((text ? JSON.parse(text) : undefined) as T);
      });
    });
    req.once('error', reject).end(payload);
  });
}

const inspect = (id: string) => engine<Container | undefined>('GET', '/containers/' + encodeURIComponent(id) + '/json', undefined, true);
const command = (...args: string[]) => exec('docker', ['--host', 'unix://' + socket, ...args], { maxBuffer: 4 * 2 ** 20 });
const helperName = (job: Job) => 'abu-update-' + job.id;
const backupName = (job: Job) => 'abu-previous-' + job.id;

export function restartDocker(): Promise<void> {
  return new Promise((done, reject) => {
    const req = request({ socketPath: socket, method: 'POST', path: '/containers/' + encodeURIComponent(hostname()) + '/restart' },
      response => { response.resume(); });
    req.once('finish', done).once('error', reject).end();
  });
}

export function cloneContainer(old: Container, job: Job) {
  // The names of the task images are the new server image's own.
  const env = old.Config.Env.filter(value => !/^(ABU_DATA_DIR|ABU_ENV_IMAGE_VERSION|ABU_TASK_IMAGE|ABU_CONNECTOR_IMAGE|ABU_DOCKER_TRIAL|ABU_DOCKER_TRIAL_VERSION|ABU_UPDATE_TRIAL)=/u.test(value));
  const endpoints = Object.fromEntries(Object.entries(old.NetworkSettings.Networks).map(([name, endpoint]) => [
    name, { IPAMConfig: endpoint.IPAMConfig, Links: endpoint.Links, Aliases: endpoint.Aliases?.filter(alias => alias !== old.Id.slice(0, 12)),
      DriverOpts: endpoint.DriverOpts },
  ]));
  const host: Container['HostConfig'] = { ...old.HostConfig, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } };
  const labels: Record<string, string> = { ...old.Config.Labels, 'org.abu.update': job.id };
  return { ...old.Config, Image: job.image, Hostname: old.Config.Hostname === old.Id.slice(0, 12) ? '' : old.Config.Hostname,
    Env: [...env, 'ABU_DATA_DIR=' + job.dataDir, 'ABU_ENV_IMAGE_VERSION=' + job.imageVersion, 'ABU_DOCKER_TRIAL=' + job.id, 'ABU_DOCKER_TRIAL_VERSION=' + job.to],
    Labels: labels,
    HostConfig: host,
    NetworkingConfig: { EndpointsConfig: endpoints },
  };
}

export async function prepareDockerUpdate(from: string, to: string, imageVersion: string, images: ContainerImages, dataDir: string) {
  const old = await inspect(hostname());
  if (!old || old.HostConfig.AutoRemove) throw new Error('Docker 更新需要可保留的原容器');
  for (const kind of ['server', 'task', 'connector'] as const) {
    await command('pull', images[kind]);
    const image = await engine<{ Id: string; Architecture: string; Os: string }>('GET', '/images/' + encodeURIComponent(images[kind]) + '/json');
    if (image.Os !== 'linux' || image.Architecture !== (process.arch === 'x64' ? 'amd64' : process.arch)) {
      throw new Error('The signed Docker image targets a different platform');
    }
    if (kind !== 'server') {
      const tag = 'abu-' + kind + ':' + imageVersion;
      const previous = await engine<{ Id: string } | undefined>('GET', '/images/' + encodeURIComponent(tag) + '/json', undefined, true);
      if (previous && previous.Id !== image.Id) throw new Error('An installed environment image uses this version with different contents');
      if (!previous) await command('image', 'tag', images[kind], tag);
    }
  }
  return { id: randomUUID(), old: old.Id, name: old.Name.slice(1), from, to, image: images.server, imageVersion, dataDir, policy: old.HostConfig.RestartPolicy };
}

export function updateHelperConfig(source: Container, job: Job) {
  const { Binds, Mounts, VolumesFrom, GroupAdd, UsernsMode } = source.HostConfig;
  return {
    Image: source.Image, User: source.Config.User,
    Entrypoint: ['/usr/local/bin/node'], Cmd: [program, 'supervise', JSON.stringify(job)],
    Env: ['ABU_DATA_DIR=' + job.dataDir],
    Labels: { 'org.abu.update-helper': job.id, 'org.abu.update-source': job.old },
    HostConfig: { Binds, Mounts, VolumesFrom, GroupAdd, UsernsMode, NetworkMode: 'none', RestartPolicy: { Name: 'always' } },
  };
}

export async function launchDockerUpdate(job: Job) {
  const update = join(job.dataDir, 'update');
  writeFileSync(join(update, 'docker-job.next'), JSON.stringify(job), { mode: 0o600, flush: true });
  renameSync(join(update, 'docker-job.next'), join(update, 'docker-job'));
  syncFile(update);
  const source = await inspect(job.old);
  if (!source) throw new Error('Original Docker container is unavailable');
  const helper = await engine<{ Id: string }>('POST', '/containers/create?name=' + helperName(job), updateHelperConfig(source, job));
  await command('start', helper.Id);
}

function restoreData(job: Job, directory: string) {
  const update = join(directory, 'update');
  if (existsSync(join(update, 'activating'))) markActivated(directory);
  if (existsSync(join(update, 'pending'))) {
    restoreSnapshotData(directory, job.from, job.to);
    rmSync(join(update, 'pending'));
    syncFile(update);
  }
}

async function policy(id: string, value: Policy) {
  await engine('POST', '/containers/' + id + '/update', { RestartPolicy: value });
}

const docker = {
  inspect, policy,
  command: async (...args: string[]) => { await command(...args); },
  create: (name: string, config: ReturnType<typeof cloneContainer>) =>
    engine<{ Id: string }>('POST', '/containers/create?name=' + encodeURIComponent(name), config),
};

async function rollback(job: Job, directory: string, api: typeof docker) {
  const candidate = await api.inspect(job.name);
  if (candidate?.Config.Labels['org.abu.update'] === job.id) {
    await api.command('rm', '--force', candidate.Id);
  }
  const old = await api.inspect(job.old);
  if (!old) throw new Error('Original Docker container is unavailable');
  if (old.State.Running) await api.command('stop', old.Id);
  restoreData(job, directory);
  if (old.Name !== '/' + job.name) await api.command('rename', old.Id, job.name);
  await api.policy(old.Id, job.policy);
  await api.command('start', old.Id);
}

async function trial(job: Job, directory: string, api: typeof docker) {
  const update = join(directory, 'update');
  const healthy = join(update, 'healthy-' + job.id);
  if (!existsSync(healthy)) {
    const old = await api.inspect(job.old);
    if (!old) throw new Error('Original Docker container is unavailable');
    await api.policy(old.Id, { Name: 'no', MaximumRetryCount: 0 });
    if (old.State.Running) await api.command('stop', old.Id);
    if (old.Name !== '/' + backupName(job)) await api.command('rename', old.Id, backupName(job));
    let candidate = await api.inspect(job.name);
    if (!candidate) {
      const created = await api.create(job.name, cloneContainer(old, job));
      candidate = await api.inspect(created.Id);
    }
    if (candidate?.Config.Labels['org.abu.update'] !== job.id) throw new Error('Unexpected Docker trial container');
    if (existsSync(join(update, 'activating'))) markActivated(directory);
    if (candidate.State.Status === 'created') await api.command('start', candidate.Id);
    const running = await api.inspect(candidate.Id);
    if (!running?.State.Running) throw new Error('Docker trial stopped before reporting health');
    const deadline = Date.parse(running.State.StartedAt) + 120_000;
    while (!existsSync(healthy)) {
      if (Date.now() >= deadline || !(await api.inspect(candidate.Id))?.State.Running) throw new Error('Docker trial did not report health');
      await delay(500);
    }
  }
  const active = await api.inspect(job.name);
  if (active?.Config.Labels['org.abu.update'] !== job.id) throw new Error('Unexpected healthy Docker container');
  syncFile(healthy);
  syncFile(update);
  if (!active.State.Running && await api.inspect(job.old)) throw new Error('Docker trial exited before update completion');
  await api.policy(active.Id, job.policy);
  if (await api.inspect(job.old)) await api.command('rm', job.old);
  rmSync(join(update, 'pending'), { force: true });
  syncFile(update);
}

export async function coordinateDockerUpdate(job: Job, api = docker) {
  const directory = job.dataDir;
  const update = join(directory, 'update');
  const failed = join(update, 'docker-failed-' + job.id);
  if (!existsSync(failed)) {
    try { await trial(job, directory, api); } catch (error) {
      if (existsSync(join(update, 'healthy-' + job.id)) && !await api.inspect(job.old)) throw error;
      writeFileSync(failed, String(error), { flush: true });
      syncFile(update);
    }
  }
  if (existsSync(failed)) await rollback(job, directory, api);
  rmSync(join(update, 'docker-job'), { force: true });
  syncFile(update);
  await api.command('rm', '--force', helperName(job));
}

export async function recoverDockerStartup(directory: string) {
  const update = join(directory, 'update');
  const marker = ['activating', 'pending'].find(file => existsSync(join(update, file)));
  if (!marker) return;
  const { from, to } = JSON.parse(readFileSync(join(update, marker), 'utf8'));
  versionId(from); versionId(to);
  if (process.env.ABU_DOCKER_TRIAL_VERSION === to) return;
  const control = join(update, 'docker-job');
  const job = existsSync(control) ? JSON.parse(readFileSync(control, 'utf8')) as Job : undefined;
  if (job && job.from === from && job.to === to && job.dataDir === directory) {
    const helper = await inspect(helperName(job));
    if (helper) {
      const source = await inspect(hostname());
      if (!source || source.Id !== job.old || helper.Image !== source.Image || !z.uuid().safeParse(job.id).success ||
          helper.Config.Labels['org.abu.update-helper'] !== job.id || helper.Config.Labels['org.abu.update-source'] !== source.Id) {
        throw new Error('Unexpected Docker update helper');
      }
      if (!helper.State.Running) await command('start', helper.Id);
      while (existsSync(join(update, marker))) await delay(500);
      return;
    }
  }
  if (marker === 'activating') markActivated(directory);
  restoreSnapshotData(directory, from, to);
  rmSync(join(update, 'pending'));
  syncFile(update);
}
