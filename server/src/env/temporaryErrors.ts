// A run whose preparation failed for a passing reason is prepared again later. The place that talks
// to a local service or starts a process marks the errors it knows to pass; nobody else decides by
// an error's text or code, because the same code from a connector or a website means something else.

const temporary = new WeakSet<Error>();
const SERVICE_CODES: ReadonlySet<unknown> = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']);
const PROCESS_CODES: ReadonlySet<unknown> = new Set(['EAGAIN', 'EMFILE', 'ENFILE']);

export function markTemporary(error: Error): void {
  temporary.add(error);
}

function markCode(error: unknown, codes: ReadonlySet<unknown>): void {
  if (error instanceof Error && 'code' in error && codes.has(error.code)) markTemporary(error);
}

/** A request to a service of this machine failed: it was not listening, or it dropped the request. */
export function markServiceError(error: unknown): void {
  markCode(error, SERVICE_CODES);
}

/** A process did not start: the machine had none, or no pipe, to give at that moment. */
export function markSpawnError(error: unknown): void {
  markCode(error, PROCESS_CODES);
}

/** Whether what failed can succeed a little later; of several failures, only when each of them can. */
export function isTemporary(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return temporary.has(error) || (error instanceof AggregateError && error.errors.length > 0 && error.errors.every(isTemporary));
}
