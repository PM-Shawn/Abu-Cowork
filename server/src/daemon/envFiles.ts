import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import type { EnvHandle, EnvPath } from '../env/driver';
import { WorkerRequestFailure } from './workerProcess';

// The daemon's answer to a worker's `env.file` request: the operation runs in the run's
// task environment through its driver.

/** envd reports a missing path with the operating system's text for ENOENT. */
const ENV_NOT_FOUND = /\(os error 2\)$/;

export async function answerFileRequest(handle: EnvHandle, params: Record<string, unknown>): Promise<unknown> {
  const path = params.path as EnvPath;
  const notFound = (error: Error): never => {
    if (ENV_NOT_FOUND.test(error.message)) throw new WorkerRequestFailure(WORKER_ERROR_CODES.notFound, 'Path does not exist');
    throw error;
  };
  switch (params.op) {
    case 'read':
      return { data: Buffer.from(await handle.file.read(path).then(undefined, notFound)).toString('base64') };
    case 'write':
      await handle.file.write(path, Buffer.from(params.data as string, 'base64'));
      return { ok: true };
    case 'list':
      return { entries: await handle.file.list(path).then(undefined, notFound) };
    case 'mkdir':
      await handle.file.mkdir(path);
      return { ok: true };
    case 'rename': {
      const to = params.to as EnvPath;
      // The worker names `to` with its root; the environment moves a file within one root.
      if (to.root !== path.root) throw new WorkerRequestFailure(-32602, 'A file moves within its own root');
      await handle.file.rename(path, to.path).then(undefined, notFound);
      return { ok: true };
    }
    case 'remove':
      await handle.file.remove(path).then(undefined, notFound);
      return { ok: true };
    case 'digest':
      return { sha256: await handle.file.digest(path).then(undefined, notFound) };
    default:
      throw new WorkerRequestFailure(-32602, `Unknown file operation ${String(params.op)}`);
  }
}
