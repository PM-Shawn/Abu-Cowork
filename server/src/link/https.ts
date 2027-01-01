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
      void serveStream(stream, handler()).catch(async (error: unknown) => {
        console.warn('[https] browser connection ended:', error);
        const [closed] = await Promise.allSettled([stream.finish()]);
        if (closed.status === 'rejected') console.warn('[https] stream finish failed:', closed.reason);
      });
    }
  };
}

async function serveStream(stream: LinkStream, serve: BrowserConnectionHandler | undefined): Promise<void> {
  const reader = new LineReader(stream, HEADER_LIMIT);
  const line = await reader.next();
  if (!serve || line === null) return stream.finish();
  const { remoteAddr } = forwardHeader.parse(JSON.parse(line));
  await serve({ stream, remoteAddr, rest: reader.takeRest() });
}
