import type { KeyObject } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodRouter } from '../link/session';
import type { Store } from '../store/store';
import {
  ActivationRefused, UpdateFailure, UpdateService, acceptManifest, releaseArtifacts, signedUpdate, stageArtifact, updateFailureCode, type Download,
} from './check';
import { clearRefusedUpdate, markActivated, markPendingUpdate, updateSnapshot, waitingForTasks } from './install';
import { releaseConfiguration } from './releaseConfig';
import { launchDockerUpdate, prepareDockerUpdate, restartDocker } from './docker';

type Mode = 'now' | 'whenIdle';
type Options = {
  store: Store; events: () => EventLog; version: string;
  setUpdatePause: (paused: boolean, atBoundary?: boolean) => void;
  beforeSnapshot?: () => Promise<void>;
  release?: { base: URL; publicKey: KeyObject }; get?: Download; architecture?: string;
  activate?: (from: string, to: string) => Promise<void>; restart?: () => Promise<void>;
};

async function activate(from: string, to: string) {
  const socket = connect('/run/abu-update.sock');
  socket.end(JSON.stringify({ from, to }));
  const response = [];
  for await (const chunk of socket) response.push(chunk);
  activationReply(Buffer.concat(response).toString('utf8'));
}

/** Reads the update helper's reply (`Activation` of host.ts); any other reply may follow a partial switch. */
export function activationReply(reply: string): void {
  if (reply === 'installCommandRequired\n') throw new ActivationRefused();
  if (reply !== 'activated\n') throw new Error('Release activation failed');
}

function restart() {
  return new Promise<void>((resolve, reject) => {
    if (!process.send) throw new Error('Update supervisor is unavailable');
    process.send({ type: 'abu:restart' }, error => error ? reject(error) : resolve());
  });
}

export class UpdateManager {
  private readonly options: Options;
  private readonly service: UpdateService;
  private readonly release: Options['release'];
  private readonly controller = new AbortController();
  private readonly get: Download;
  private work?: Promise<void>;
  private handedOff = false;

  constructor(options: Options) {
    this.options = options;
    this.release = options.release ?? releaseConfiguration();
    this.service = new UpdateService(options.store, options.events, options.version);
    this.get = options.get ?? (url => fetch(url, { signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(600_000)]) }));
    const { state } = this.status();
    if (state === 'waitingForTasks' || state === 'downloading' || state === 'installing') {
      const mode = options.store.db.prepare("SELECT value FROM settings WHERE key='updateRequestMode'").get()?.value;
      options.setUpdatePause(true, mode === 'now');
    }
  }

  status() { return this.service.status(); }

  private requireSupervisor() {
    if (this.docker) return;
    if (!this.options.activate && (!process.send || process.env.ABU_SUPERVISOR_SYSTEMD !== '1')) {
      throw new RpcFailure(RpcErrorCode.invalidRequest, '当前服务器启动方式不支持自动切换版本。请使用安装命令更新服务器。');
    }
  }

  private get docker() { return !this.options.activate && Boolean(process.env.ABU_TASK_RUNTIME) && !process.send; }

  start(mode: Mode) {
    if (!this.release) throw new RpcFailure(RpcErrorCode.invalidRequest, '当前构建缺少更新地址和发布公钥');
    this.requireSupervisor();
    const { store } = this.options;
    return store.transaction(() => {
      const status = this.service.request();
      if (!this.handedOff) {
        store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('updateRequestMode',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
          .run(mode, store.now());
        this.options.setUpdatePause(true, mode === 'now');
      }
      return status;
    });
  }

  cancel() {
    const status = this.service.cancel();
    if (status.state === 'available') {
      this.options.store.db.prepare("DELETE FROM settings WHERE key='updateRequestMode'").run();
      this.options.setUpdatePause(false);
    }
    return status;
  }

  register(router: MethodRouter) {
    router.register('update.status', (_params, context) => {
      requireDesktop(context);
      return this.status();
    });
    router.register('update.start', ({ mode }, context) => {
      requireDesktop(context);
      const status = this.start(mode);
      context.afterReply(() => { void this.poll().then(undefined, error => console.error('Update check failed', error)); });
      return status;
    });
    router.register('update.cancel', (_params, context) => {
      requireDesktop(context);
      return this.cancel();
    });
  }

  poll(): Promise<void> {
    if (!this.release || this.handedOff || this.controller.signal.aborted) return Promise.resolve();
    this.work ??= this.tick(this.release).finally(() => { this.work = undefined; });
    return this.work;
  }

  async stop() {
    this.controller.abort();
    if (this.work) await Promise.allSettled([this.work]);
  }

  private async tick(source: NonNullable<Options['release']>) {
    const { store, version, setUpdatePause } = this.options;
    let current = this.status();
    if (current.state !== 'installing' && current.state !== 'downloading' && current.state !== 'waitingForTasks') {
      current = await this.service.poll(source.base, source.publicKey, this.get);
    } else if (current.state === 'waitingForTasks' && !waitingForTasks(store)) current = this.service.request();
    const to = current.toVersion;
    if (!to || (current.state !== 'downloading' && current.state !== 'installing')) return;
    const mode = store.db.prepare("SELECT value FROM settings WHERE key='updateRequestMode'").get()?.value;
    setUpdatePause(true, mode === 'now');
    const update = join(store.dataDir, 'update');
    const intent = join(update, 'activating');
    let freezing = false;
    let dockerJob: Awaited<ReturnType<typeof prepareDockerUpdate>> | undefined;
    const relaunch = this.options.restart ?? (this.docker ? restartDocker : restart);
    try {
      this.requireSupervisor();
      if (waitingForTasks(store)) return;
      await mkdir(update, { recursive: true, mode: 0o700 });
      const { manifest, bytes, signature } = await signedUpdate(source.base, source.publicKey, this.get);
      acceptManifest(store, manifest);
      if (manifest.version !== to) throw new UpdateFailure('artifactMismatch', 'The signed release has changed');
      const arch = this.options.architecture ?? process.arch;
      if (this.docker) {
        const images = (arch === 'x64' || arch === 'arm64') && manifest.containers?.[arch];
        if (!images) throw new Error('Docker 更新需要发布者在签名清单中提供当前架构的容器镜像地址和 SHA-256 摘要。');
        dockerJob = await prepareDockerUpdate(version, to, manifest.imageVersion, images, store.dataDir);
      } else {
        const stage = await mkdtemp(join(update, '.release-'));
        try {
          for (const { name } of releaseArtifacts(to, arch)) await stageArtifact(stage, source.base, manifest, name, this.get);
          await writeFile(join(stage, 'latest.json'), bytes, { mode: 0o600 });
          await writeFile(join(stage, 'latest.json.sig'), signature, { mode: 0o600 });
          const ready = join(update, 'release-' + to);
          await rm(ready, { force: true, recursive: true });
          await rename(stage, ready);
        } finally { await rm(stage, { force: true, recursive: true }); }
      }
      this.controller.signal.throwIfAborted();
      if (current.state !== 'installing') this.service.installing();
      if (this.options.beforeSnapshot) {
        freezing = true;
        await this.options.beforeSnapshot();
      }
      updateSnapshot(store, version, to);
      markPendingUpdate(store.dataDir, version, to, 'activating');
      if (dockerJob) {
        await launchDockerUpdate(dockerJob);
        this.handedOff = true;
        return;
      }
      await (this.options.activate ?? activate)(version, to);
      markActivated(store.dataDir);
    } catch (error) {
      // The helper changed nothing, so the update ends as one that failed before activation.
      if (error instanceof ActivationRefused) clearRefusedUpdate(store.dataDir, version, to);
      if (!existsSync(intent) && !existsSync(join(update, 'pending'))) {
        if (this.controller.signal.aborted) return;
        console.error('Update failed', error);
        this.service.record('available', to, updateFailureCode(error));
        if (freezing) {
          this.handedOff = true;
          await relaunch();
        } else setUpdatePause(false);
        return;
      }
      // The link may already have changed when the helper connection was interrupted.
      console.error('Update activation requires supervisor recovery', error);
    }
    this.handedOff = true;
    await relaunch();
  }
}
