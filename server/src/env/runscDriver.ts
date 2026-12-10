import { createConnection } from 'node:net';
import { totalmem } from 'node:os';
import type { Duplex } from 'node:stream';
import { acquireEnvironment, environmentId, validateLimits, type EnvDriver } from './driver';
import { EgressProxy } from './egressProxy';
import { attachEnvironment } from './frames';

export const envctlSocket = '/run/abu/envctl.sock';
type Request = { op: string; envId: string; [key: string]: unknown };

export async function envctlRequest(wire: Duplex, request: Request): Promise<{ bytes?: number }> {
  let acknowledged = false;
  try {
    const json = Buffer.from(JSON.stringify(request));
    if (json.length > 4096) throw new Error('Environment request exceeds 4096 bytes');
    wire.write(Buffer.concat([json, Buffer.from('\n')]));
    let reply = Buffer.alloc(0);
    let tail: Buffer | undefined;
    let result: { bytes?: number } | undefined;
    for await (const chunk of wire.iterator({ destroyOnReturn: false })) {
      reply = Buffer.concat([reply, chunk]);
      if (reply.length < 4) continue;
      const length = reply.readUInt32BE();
      if (length < 1 || length > 65536) throw new Error('Invalid envctl reply length');
      if (reply.length < 4 + length) continue;
      const message = JSON.parse(reply.toString('utf8', 4, 4 + length));
      if (message.ok !== true) throw new Error(message.error ?? 'Invalid envctl reply');
      result = message;
      tail = reply.subarray(4 + length);
      break;
    }
    if (!tail || !result) throw new Error('Incomplete envctl reply');
    if (tail.length) wire.unshift(tail);
    acknowledged = true;
    return result;
  } finally {
    if (!acknowledged) wire.destroy();
  }
}

async function action(request: Request) {
  const wire = createConnection(envctlSocket);
  const reply = await envctlRequest(wire, request);
  wire.end();
  return reply;
}

export class RunscDriver implements EnvDriver {
  private readonly proxy: (id: string) => EgressProxy;
  constructor(proxy = (id: string) => new EgressProxy(id)) { this.proxy = proxy; }
  create(envId: string, opts: Parameters<EnvDriver['create']>[1]) {
    return acquireEnvironment(envctlSocket + '/' + envId, () => this.createEnvironment(envId, opts));
  }
  private async createEnvironment(envId: string, opts: Parameters<EnvDriver['create']>[1]) {
    environmentId(envId);
    validateLimits(opts.limits, totalmem());
    const { workspace, imageVersion, limits: { upperBytes, memoryBytes } } = opts;
    await action({ op: 'create', envId, workspace, imageVersion, upperBytes, memoryBytes });
    let ready = false;
    try {
      await action({ op: 'start', envId });
      const connection = await this.connect(envId);
      await connection.ready;
      ready = true;
      return connection.handle;
    } finally {
      if (!ready) await action({ op: 'stop', envId });
    }
  }

  open(envId: string) {
    // A paused environment handles its queued handshake as soon as it resumes.
    return acquireEnvironment(envctlSocket + '/' + envId, async () => (await this.connect(envId)).handle);
  }

  private async connect(envId: string) {
    environmentId(envId);
    const wire = createConnection(envctlSocket);
    await envctlRequest(wire, { op: 'exec', envId });
    const perform = async (op: string) => { await action({ op, envId }); };
    const handle = attachEnvironment(wire, {
      pause: () => perform('pause'), resume: () => perform('resume'),
      reclaim: async () => { await perform('stop'); wire.destroy(); },
      destroy: async () => { await perform('delete'); wire.destroy(); },
      memoryCurrent: async () => {
        const { bytes } = await action({ op: 'memoryCurrent', envId });
        if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid memory.current');
        return bytes;
      },
    }, this.proxy(envId));
    const ready = handle.ready();
    void ready.then(undefined, error => wire.destroy(error));
    return { handle, ready };
  }
}
