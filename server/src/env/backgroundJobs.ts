import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { EnvHandle, ExecSession } from './driver';

export interface EnvJobRecord {
  scope: string;
  status: 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  settleOrder: number;
  jobId: string;
  toolUseId: string;
  output: string;
  nextOffset: number;
  done: boolean;
  interrupted: boolean;
  exitCode: number | null;
}

interface JobStore {
  get(id: string): EnvJobRecord | undefined;
  set(id: string, row: EnvJobRecord): unknown;
  delete(id: string): unknown;
  values(): Iterable<EnvJobRecord>;
}

interface JobInput {
  toolUseId: string; cmd: string[]; cwd: string; env: Record<string, string>; stdin?: string;
  maxOutputBytes: number; timeoutMs: number; background: true;
}

/** One instance per execution environment. The daemon owns the durable record store. */
export class EnvBackgroundJobs {
  private readonly sessions = new Map<string, ExecSession>();
  // Settles once the command's record is final.
  private readonly settled = new Map<string, Promise<void>>();
  private readonly interrupting = new Set<string>();
  private readonly env: Pick<EnvHandle, 'exec'>;
  private readonly store: JobStore;
  private readonly scope: string;

  constructor(env: Pick<EnvHandle, 'exec'>, store: JobStore, scope = 'default') {
    this.env = env;
    this.store = store;
    this.scope = scope;
    for (const row of [...store.values()]) {
      if (row.scope === scope && !row.done) store.set(row.jobId, {
        ...row, done: true, interrupted: true, status: 'interrupted', settleOrder: this.nextOrder(),
      });
    }
    this.prune();
  }

  private prune() {
    const settled = [...this.store.values()].filter(row => row.done).sort((a, b) => a.settleOrder - b.settleOrder);
    for (const row of settled.filter(row => row.scope === this.scope).slice(0, -20)) this.store.delete(row.jobId);
    for (const row of settled.filter(row => this.store.get(row.jobId)).slice(0, -100)) this.store.delete(row.jobId);
  }

  private nextOrder() {
    let largest = 0;
    for (const row of this.store.values()) largest = Math.max(largest, row.settleOrder);
    return largest + 1;
  }

  private row(jobId: string) {
    const row = this.store.get(jobId);
    if (!row || row.scope !== this.scope) throw new Error('Unknown background command');
    return row;
  }

  start(input: JobInput) {
    const previous = [...this.store.values()].find(row => row.scope === this.scope && row.toolUseId === input.toolUseId);
    if (previous) return { jobId: previous.jobId };
    const limit = input.maxOutputBytes;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid output limit');
    const jobId = 'bg-' + randomUUID();
    const row: EnvJobRecord = { jobId, scope: this.scope, status: 'running', settleOrder: 0,
      toolUseId: input.toolUseId, output: '', nextOffset: 0, done: false, interrupted: false, exitCode: null };
    this.store.set(jobId, row);
    let session: ExecSession | undefined;
    try {
      session = this.env.exec(input.cmd, { cwd: input.cwd, env: input.env, stdin: input.stdin !== undefined });
    } finally {
      if (!session) this.store.delete(jobId);
    }
    this.sessions.set(jobId, session);
    const append = (text: string) => {
      const current = this.store.get(jobId);
      if (!text || row.done || !current || current.done) return;
      row.status = current.status;
      row.output += text;
      row.nextOffset += text.length;
      if (row.output.length > 1024 * 1024) {
        let cut = row.output.length - 1024 * 1024;
        if (row.output.charCodeAt(cut) >= 0xdc00 && row.output.charCodeAt(cut) <= 0xdfff) ++cut;
        row.output = row.output.slice(cut);
      }
      if (Buffer.byteLength(row.output) > limit) {
        const bytes = Buffer.from(row.output);
        let start = bytes.length - limit;
        while ((bytes[start] & 0xc0) === 0x80) ++start;
        row.output = bytes.subarray(start).toString();
      }
      this.store.set(jobId, { ...row });
    };
    const outputs = [session.stdout, session.stderr].map(stream => {
      const decoder = new StringDecoder('utf8');
      stream.on('data', (chunk: Buffer) => append(decoder.write(chunk)));
      return decoder;
    });
    const finish = (exitCode: number | null) => {
      this.sessions.delete(jobId);
      this.settled.delete(jobId);
      const interrupted = exitCode === null || this.interrupting.delete(jobId);
      const current = this.store.get(jobId);
      if (!current || current.done) return;
      for (const output of outputs) append(output.end());
      const status = interrupted ? 'interrupted' : current.status === 'stopping' ? 'stopped' : exitCode === 0 ? 'completed' : 'failed';
      Object.assign(row, { exitCode, done: true, interrupted, status, settleOrder: this.nextOrder() });
      this.store.set(jobId, { ...row });
      this.prune();
    };
    this.settled.set(jobId, session.exit.then(finish, () => finish(null)));
    if (input.stdin !== undefined) {
      // A command may end without reading its input. Its exit gives the result.
      session.stdin!.on('error', () => {});
      session.stdin!.end(Buffer.from(input.stdin, 'base64'));
    }
    return { jobId };
  }

  read({ jobId, offset }: { jobId: string; offset: number }) {
    const row = this.row(jobId);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > row.nextOffset) throw new RangeError('Invalid output offset');
    const first = row.nextOffset - row.output.length;
    return { output: row.output.slice(Math.max(0, offset - first)), nextOffset: row.nextOffset,
      done: row.done, exitCode: row.exitCode, interrupted: row.interrupted, truncated: offset < first, status: row.status };
  }

  /**
   * Ends every running command as interrupted and waits until their records are final; the
   * output they printed stays readable.
   */
  async interruptAll(): Promise<void> {
    await Promise.all([...this.sessions].map(async ([jobId, session]) => {
      this.interrupting.add(jobId);
      await session.terminate();
      await this.settled.get(jobId);
    }));
  }

  async stop({ jobId }: { jobId: string }) {
    const row = this.row(jobId);
    if (!row.done && row.status !== 'stopping') {
      const session = this.sessions.get(jobId);
      if (!session) throw new Error('Missing background command session');
      this.store.set(jobId, { ...row, status: 'stopping' });
      let requested = false;
      try {
        await session.terminate();
        requested = true;
      } finally {
        const latest = this.store.get(jobId);
        if (!requested && latest?.status === 'stopping') this.store.set(jobId, { ...latest, status: 'running' });
      }
    }
    return { ok: true as const };
  }
}
