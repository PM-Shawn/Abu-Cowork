import type { createNodeSecretRedactor } from './hosts/nodeSecretRedactor';

export function workerOutput<T>(message: T, redactor: ReturnType<typeof createNodeSecretRedactor>): T {
  if (message && typeof message === 'object' && 'method' in message
    && (message.method === 'env.cdp' || message.method === 'browser.frame' || message.method === 'browser.login.refresh')) {
    return message;
  }
  // Only validated storage parameters carry literal file data and paths.
  if (message && typeof message === 'object' && 'method' in message && 'params' in message
    && (message.method === 'memory.commit' || message.method === 'memory.touch')) {
    const { params, ...envelope } = message;
    return { ...redactor.value(envelope), params } as T;
  }
  return redactor.value(message);
}
