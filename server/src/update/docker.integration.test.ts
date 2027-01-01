import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { testStore, type TestDir } from '../testing/fixtures';
import { coordinateDockerUpdate, updateHelperConfig, type Container, type DockerUpdateJob } from './docker';
import { markPendingUpdate, updateSnapshot } from './install';

let dir: TestDir;
let job: DockerUpdateJob;
beforeEach(() => {
  const fixture = testStore();
  const { store } = fixture;
  dir = fixture.dir;
  job = { id: 'trial', old: 'old', name: 'abu', from: '1.0.0', to: '1.1.0', image: 'registry.example/abu@sha256:' + 'a'.repeat(64),
    imageVersion: 'v1', dataDir: store.dataDir, policy: { Name: 'unless-stopped', MaximumRetryCount: 0 } };
  const root = store.dataDir;
  try {
    store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('dataEpoch','initial',0)").run();
    updateSnapshot(store, job.from, job.to);
    markPendingUpdate(root, job.from, job.to, 'activating');
    store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('trial-setting','during',0)").run();
  } finally { store.close(); }
});
afterEach(() => dir.remove());

it.each([true, false])('preserves the container configuration and completes a Docker trial with health=%s', async healthy => {
  const root = job.dataDir;
  const old: Container = { Id: 'old', Name: '/abu', Image: 'local-image',
    Config: { Env: ['HOME=/var/lib/abu/home', 'ABU_ENV_IMAGE_VERSION=v0', 'ABU_TASK_IMAGE=task@v0', 'ABU_CONNECTOR_IMAGE=connector@v0'], User: '501:502', Labels: { compose: 'original' }, Hostname: 'old' },
    HostConfig: { RestartPolicy: job.policy, GroupAdd: ['997'], Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      Mounts: [{ Type: 'volume', Source: 'abu-data', Target: root, VolumeOptions: { Subpath: 'sites/one' } }],
      PortBindings: { '7810/udp': [{ HostPort: '7810' }] } },
    NetworkSettings: { Networks: { project: { Aliases: ['abu'] } } },
    State: { Status: 'running', Running: true, StartedAt: '2026-12-01T00:00:00Z' } };
  const containers = new Map([[old.Id, old]]);
  const commands: string[][] = [];
  const helper = updateHelperConfig(old, job);
  expect(helper.User).toBe('501:502');
  expect(helper.HostConfig).toMatchObject({ GroupAdd: ['997'], Binds: old.HostConfig.Binds, Mounts: old.HostConfig.Mounts });
  expect(JSON.parse(helper.Cmd.at(-1)!)).toMatchObject({ dataDir: root });
  await coordinateDockerUpdate(job, {
    inspect: async id => [...containers.values()].find(item => item.Id === id || item.Name === '/' + id),
    policy: async (id, policy) => { containers.get(id)!.HostConfig.RestartPolicy = policy; },
    create: async (name, config) => {
      expect(config.HostConfig.Binds).toEqual(old.HostConfig.Binds);
      expect(config.HostConfig.Mounts).toEqual(old.HostConfig.Mounts);
      expect(config.Env).toContain('ABU_DATA_DIR=' + root);
      expect(config.HostConfig.PortBindings).toEqual(old.HostConfig.PortBindings);
      expect(config.NetworkingConfig.EndpointsConfig.project.Aliases).toEqual(['abu']);
      expect(config.Env).toContain('ABU_ENV_IMAGE_VERSION=v1');
      expect(config.Env.filter(value => /^ABU_(TASK|CONNECTOR)_IMAGE=/u.test(value))).toEqual([]);
      expect(config.Labels.compose).toBe('original');
      expect(config.Image).toBe(job.image);
      containers.set('new', { ...old, Id: 'new', Name: '/' + name, Config: config,
        HostConfig: config.HostConfig, State: { ...old.State, Status: 'created', Running: false } });
      return { Id: 'new' };
    },
    command: async (...args) => {
      commands.push(args);
      const [action, id, value] = args;
      if (action === 'rename') containers.get(id)!.Name = '/' + value;
      if (action === 'stop') containers.get(id)!.State.Running = false;
      if (action === 'rm') containers.delete(value ?? id);
      if (action === 'start') {
        expect(id === 'old' || existsSync(join(root, 'update/pending'))).toBe(true);
        containers.get(id)!.State.Running = healthy || id === 'old';
        if (healthy && id === 'new') writeFileSync(join(root, 'update/healthy-' + job.id), '');
      }
    },
  });
  expect(existsSync(join(root, 'update/pending'))).toBe(false);
  expect([...containers.keys()]).toEqual([healthy ? 'new' : 'old']);
  expect([...containers.values()][0]).toMatchObject({ Name: '/abu', State: { Running: true }, HostConfig: { RestartPolicy: job.policy } });
  expect(commands.at(-1)).toEqual(['rm', '--force', 'abu-update-trial']);
  const db = new DatabaseSync(join(root, 'abu.db'));
  try {
    expect(Boolean(db.prepare("SELECT 1 FROM settings WHERE key='trial-setting'").get())).toBe(healthy);
    expect(db.prepare("SELECT value FROM settings WHERE key='dataEpoch'").get()?.value === 'initial').toBe(healthy);
  } finally { db.close(); }
});
