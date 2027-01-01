import type { CDPSession } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';

/** How long a browser command may go unanswered; the browser defers page commands while a navigation is pending. */
export const CDP_COMMAND_TIMEOUT_MS = 15_000;

/** A browser command or action that was not answered within its limit. */
export class BrowserCommandTimeout extends RuntimeCapabilityFailure {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserCommandTimeout';
  }
}

/** `work`, or a `BrowserCommandTimeout` once `ms` pass without an answer. */
export function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BrowserCommandTimeout(`${what} was not answered within ${ms} ms`)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/**
 * Gives every command of `session` the answer limit. A page evaluation that awaits a promise runs as long as the
 * action it carries, and its caller bounds it.
 */
export function limitCommands(session: CDPSession): CDPSession {
  const send = session.send.bind(session);
  session.send = ((method: string, params?: Record<string, unknown>) => {
    const awaited = (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') && params?.awaitPromise === true;
    const sent = send(method as Parameters<CDPSession['send']>[0], params as never);
    return awaited ? sent : within(sent, CDP_COMMAND_TIMEOUT_MS, `Browser command ${method}`);
  }) as CDPSession['send'];
  return session;
}
