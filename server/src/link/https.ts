import type { LinkConnection, LinkStream } from '@abu/link-native';
import { z } from 'zod';
import { LineReader } from './lines';

const HEADER_LIMIT = 1024;
const forwardHeader = z.strictObject({ remoteAddr: z.string().min(1) });

/**
 * Serves one browser connection that abu-gate forwarded by SNI. The TLS bytes after the header
 * line belong to the browser; `rest` holds any of them read together with the header.
 */
export type BrowserConnectionHandler = (input: { stream: LinkStream; remoteAddr: string; rest: Uint8Array }) => Promise<void>;

/**
 * `abu-http/1`: abu-gate opens a stream per browser connection and writes `{remoteAddr}` first.
 * The certificate and the web pages arrive with W11; until a handler is installed each
 * stream is closed (the connection itself was already checked to come from the gate).
 */
export function createHttpConnectionHandler(handler: () => BrowserConnectionHandler | undefined) {
  return async (connection: LinkConnection): Promise<void> => {
    for (;;) {
      const stream = await connection.acceptBi();
      const reader = new LineReader(stream, HEADER_LIMIT);
      const line = await reader.next();
      if (line === null) continue;
      const { remoteAddr } = forwardHeader.parse(JSON.parse(line));
      const serve = handler();
      if (!serve) {
        await stream.finish();
        continue;
      }
      // One browser's failure ends its own stream only.
      void serve({ stream, remoteAddr, rest: reader.takeRest() })
        .catch((error: unknown) => console.warn('[https] browser connection ended:', error instanceof Error ? error.message : error));
    }
  };
}
