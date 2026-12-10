import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import type { EnvHandle, ExecSession } from '../env/driver';
import { conversationDirectory } from './runState';

// Background commands of a task environment (tech plan §29.2): each one runs through the
// environment's command channel while the run goes on, and its output is appended to
// `conversations/<id>/jobs/<jobId>.log`. A job whose environment was reclaimed, or that
// the daemon no longer knows after a restart, reads as finished and interrupted.

export interface JobStart {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  toolUseId: string;
}

export interface JobRead {
  output: string;
  /** Byte offset of the end of `output`, for the next read. */
  offset: number;
  done: boolean;
  exitCode: number | null;
  interrupted: boolean;
}

interface Job {
  conversationId: string;
  session: ExecSession;
  log: WriteStream;
  done: boolean;
  exitCode: number | null;
  interrupted: boolean;
}

function jobDirectory(dataDir: string, conversationId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'jobs');
}

export class BackgroundJobs {
  private readonly dataDir: string;
  private readonly jobs = new Map<string, Job>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private logPath(conversationId: string, jobId: string): string {
    return join(jobDirectory(this.dataDir, conversationId), `${jobId}.log`);
  }

  start(conversationId: string, handle: EnvHandle, params: JobStart): { jobId: string } {
    const jobId = randomUUID();
    mkdirSync(jobDirectory(this.dataDir, conversationId), { recursive: true });
    const log = createWriteStream(this.logPath(conversationId, jobId), { flags: 'a', mode: 0o600 });
    const session = handle.exec(params.cmd, { cwd: params.cwd, env: params.env, stdin: params.stdin !== undefined });
    if (session.stdin) session.stdin.end(Buffer.from(params.stdin!, 'base64'));
    const job: Job = { conversationId, session, log, done: false, exitCode: null, interrupted: false };
    session.stdout.on('data', (chunk: Buffer) => log.write(chunk));
    session.stderr.on('data', (chunk: Buffer) => log.write(chunk));
    // A reclaimed or disconnected environment ends the command without an exit code.
    void session.exit.then(
      (code) => { job.exitCode = code; },
      () => { job.interrupted = true; },
    ).then(() => {
      job.done = true;
      log.end();
    });
    this.jobs.set(jobId, job);
    return { jobId };
  }

  read(conversationId: string, jobId: string, offset: number): JobRead {
    const path = this.logPath(conversationId, jobId);
    if (!existsSync(path)) throw new Error(`Background command ${jobId} does not exist`);
    const bytes = readFileSync(path);
    const output = bytes.subarray(Math.min(offset, bytes.length)).toString('utf8');
    const job = this.jobs.get(jobId);
    if (!job || job.conversationId !== conversationId) {
      return { output, offset: bytes.length, done: true, exitCode: null, interrupted: true };
    }
    return { output, offset: bytes.length, done: job.done, exitCode: job.exitCode, interrupted: job.interrupted };
  }

  async stop(conversationId: string, jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.conversationId !== conversationId || job.done) return;
    await job.session.terminate();
  }

  /** The environment's processes were stopped: its running jobs ended without finishing. */
  interrupt(conversationId: string): void {
    for (const job of this.jobs.values()) {
      if (job.conversationId === conversationId && !job.done) {
        job.interrupted = true;
        job.done = true;
        job.log.end();
      }
    }
  }
}
