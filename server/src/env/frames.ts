import { randomInt } from 'node:crypto';
import { Duplex, PassThrough, Writable } from 'node:stream';
import type { EnvHandle, EnvPath, ExecSession, DirEntry } from './driver';
import type { EgressProxy } from './egressProxy';

// u32be length (including channel and request ID), u8 channel, u32be ID, payload.
// 0 control JSON, 1 stdout, 2 stderr, 3 stdin, 4 file bytes, 5 CDP, 6 egress.
export interface EnvFrame { channel: number; id: number; payload: Buffer }
const maxLength = 64 * 1024 * 1024 + 5;
// envd admits 128 tunnels. It frees a tunnel's slot before it writes that tunnel's close reply and
// handles one close at a time, so an open event finds at most 128 tunnels open or closing here.
const maxTunnels = 128;
// envd answers file requests, terminate and closeEgress one at a time, in the order it reads them.
// The largest of them moves 64 MiB through the socket and the environment's disk; at 1 MiB/s, far
// below the storage the server supports, that takes 64 seconds. The period is about twice that and
// runs for the oldest unanswered request only. An environment that stays silent for the whole
// period is disconnected, which ends its run through the ordinary disconnect path.
export const replyDeadlineMs = 120_000;
const deadlineCommands = new Set(['terminate', 'closeEgress']);
// The largest control message envd writes is a directory listing: 10000 entries whose names of at
// most 255 bytes take at most six characters per byte in JSON, under 16 MiB together.
const maxControlLength = 16 * 1024 * 1024;
// A control message that answers no pending request is an event or an exit record of a few hundred bytes.
const maxUnsolicitedLength = 64 * 1024;
const reportedEvents = new Set(['egressRejected', 'egressResourceWait', 'egressConnectionError', 'egressAcceptRetry', 'egressListenerError']);
const maxWarningLength = 256;
const warningsPerMinute = 10;

function checkLength(length: number) {
  if (length < 5 || length > maxLength) throw new RangeError('Invalid frame length');
}
function checkChannel(channel: number) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 6) throw new RangeError('Unknown environment channel');
}
export function encodeFrame({ channel, id, payload }: EnvFrame): Buffer {
  checkChannel(channel);
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError('Invalid request ID');
  const length = payload.length + 5;
  checkLength(length);
  const buffer = Buffer.allocUnsafe(4 + length);
  buffer.writeUInt32BE(length);
  buffer.writeUInt8(channel, 4);
  buffer.writeUInt32BE(id, 5);
  payload.copy(buffer, 9);
  return buffer;
}
export function decodeFrames(buffer: Buffer): { frames: EnvFrame[]; rest: Buffer } {
  const frames: EnvFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readUInt32BE(offset);
    checkLength(length);
    if (buffer.length - offset < length + 4) break;
    const channel = buffer.readUInt8(offset + 4);
    checkChannel(channel);
    const end = offset + 4 + length;
    frames.push({ channel, id: buffer.readUInt32BE(offset + 5), payload: buffer.subarray(offset + 9, end) });
    offset = end;
  }
  return { frames, rest: buffer.subarray(offset) };
}

type Lifecycle = Pick<EnvHandle, 'pause' | 'resume' | 'reclaim' | 'destroy' | 'memoryCurrent' | 'refreshSkills'>;
interface Receiver { frame(frame: EnvFrame): void | Promise<void>; fail(error: Error): void }
type Done = (error?: Error | null) => void;
interface Control { error?: string; result?: unknown; exit?: number; event?: string; written?: number }

export function attachEnvironment(wire: Duplex, lifecycle: Lifecycle, proxy: EgressProxy): EnvHandle & { ready(): Promise<void> } {
  const requests = new Map<number, Receiver>();
  const writeAcks = new Map<number, { length: number; done: Done }>();
  const controls = new Map<number, Done[]>();
  const tunnels = new Map<number, Duplex>();
  const closingTunnels = new Map<number, Duplex>();
  // Tunnels whose environment side reported its end. No data frame follows that event.
  const endedTunnels = new Set<number>();
  const pendingReads = new Map<Duplex, () => void>();
  const pendingOutput = new Set<string>();
  let acknowledgedOutput = false;
  let next = randomInt(1, 0x40000000);
  let closed: Error | undefined;

  function allocate() {
    if (closed) throw closed;
    if (next >= 0x80000000) throw new Error('Environment request IDs exhausted');
    return next++;
  }
  function send(channel: number, id: number, payload: Buffer) {
    if (closed) throw closed;
    wire.write(encodeFrame({ channel, id, payload }));
  }
  function control(id: number, op: string, args = {}) {
    send(0, id, Buffer.from(JSON.stringify({ ...args, op })));
  }
  // Text from the environment reaches the log as one short line, a limited number of times a minute.
  const warnings = { since: 0, count: 0, dropped: 0 };
  function warn(subject: string, detail: unknown) {
    const now = Date.now();
    if (now - warnings.since >= 60_000) Object.assign(warnings, { since: now, count: 0 });
    if (warnings.count >= warningsPerMinute) { ++warnings.dropped; return; }
    ++warnings.count;
    const text = typeof detail === 'string' && detail ? subject + ': ' + detail : subject;
    // eslint-disable-next-line no-control-regex -- the pattern removes control characters from untrusted text
    const line = text.slice(0, maxWarningLength).replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ');
    process.emitWarning(warnings.dropped ? `${line} (${warnings.dropped} earlier messages dropped)` : line);
    warnings.dropped = 0;
  }
  // Requests that wait for a reply, oldest first. The timer runs for the oldest one, and not at
  // all while the environment is paused: a frozen environment answers after it resumes.
  const awaited = new Set<{ op: string }>();
  let deadline: NodeJS.Timeout | undefined;
  let paused = false;
  function watchOldest() {
    clearTimeout(deadline);
    deadline = undefined;
    const [oldest] = awaited;
    if (!oldest || paused || closed) return;
    deadline = setTimeout(() => {
      disconnect(new Error(`Environment did not answer ${oldest.op} within ${replyDeadlineMs / 1000} seconds`));
    }, replyDeadlineMs);
    deadline.unref();
  }
  function awaitReply(op: string) {
    const entry = { op };
    awaited.add(entry);
    if (awaited.size === 1) watchOldest();
    return () => {
      const [oldest] = awaited;
      if (awaited.delete(entry) && oldest === entry) watchOldest();
    };
  }
  function command(id: number, op: string, done: Done) {
    if (closed) { done(closed); return; }
    const queue = controls.get(id) ?? [];
    if (deadlineCommands.has(op)) {
      const answered = awaitReply(op);
      const finish = done;
      done = error => { answered(); finish(error); };
    }
    queue.push(done);
    controls.set(id, queue);
    control(id, op);
  }
  function data(id: number, channel: number, chunk: Buffer, done: Done) {
    if (closed) { done(closed); return; }
    if (chunk.length > maxLength - 5) { done(new RangeError('Environment frame too large')); return; }
    writeAcks.set(id, { length: chunk.length, done });
    send(channel, id, chunk);
  }
  function duplex(id: number, channel: number, close: string) {
    let closing = false;
    function closeGuest(done: Done) {
      if (closing || closed || (!requests.has(id) && !tunnels.has(id))) { done(); return; }
      closing = true;
      if (channel === 6) {
        tunnels.delete(id);
        closingTunnels.set(id, stream);
        command(id, close, error => {
          closingTunnels.delete(id);
          endedTunnels.delete(id);
          stream.push(null);
          done(error);
        });
        return;
      }
      command(id, close, done);
    }
    const stream = new Duplex({
      read() { pendingReads.get(stream)?.(); },
      write(chunk: Buffer, _encoding, done) { data(id, channel, chunk, done); },
      final(done) { closeGuest(done); },
      destroy(error, done) {
        pendingReads.get(stream)?.();
        closeGuest(failure => done(error ?? failure ?? null));
      },
    });
    return stream;
  }
  function release(id: number, error: Error) {
    const ack = writeAcks.get(id);
    writeAcks.delete(id);
    ack?.done(error);
    const queue = controls.get(id);
    controls.delete(id);
    for (const done of queue ?? []) done(error);
  }
  function disconnect(error: Error) {
    if (closed) return;
    closed = error;
    awaited.clear();
    watchOldest();
    for (const resume of pendingReads.values()) resume();
    for (const receiver of requests.values()) receiver.fail(error);
    requests.clear();
    for (const tunnel of tunnels.values()) tunnel.destroy();
    for (const tunnel of closingTunnels.values()) tunnel.destroy();
    tunnels.clear();
    for (const id of [...writeAcks.keys(), ...controls.keys()]) release(id, error);
    wire.destroy();
  }
  function push(stream: Duplex | undefined, bytes: Buffer) {
    if (!stream || stream.destroyed || stream.push(bytes)) return;
    return new Promise<void>(resolve => pendingReads.set(stream, () => {
      pendingReads.delete(stream);
      resolve();
    }));
  }
  function receive(frame: EnvFrame): void | Promise<void> {
    const { channel, id, payload } = frame;
    if (channel === 0) {
      if (payload.length > maxUnsolicitedLength && !requests.has(id) && !controls.has(id) && !writeAcks.has(id)) {
        throw new Error('Unsolicited control frame too large');
      }
      const msg: Control = JSON.parse(payload.toString());
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('Invalid environment control message');
      if (msg.event === 'egressOpen') {
        if (id < 0x80000000 || tunnels.has(id) || closingTunnels.has(id) || tunnels.size + closingTunnels.size > maxTunnels) {
          throw new Error('Invalid egress stream');
        }
        const tunnel = duplex(id, 6, 'closeEgress');
        // A failed tunnel closes alone: the stream destroys itself, which sends closeEgress.
        tunnel.on('error', error => { if (!closed) warn('Egress tunnel closed', error.message); });
        tunnels.set(id, tunnel);
        proxy.accept(tunnel);
        return;
      }
      if (msg.event === 'egressEnd') {
        // The end of a tunnel this side has finished closing crosses the closeEgress reply.
        if (!tunnels.has(id) && !closingTunnels.has(id)) return;
        if (endedTunnels.has(id)) throw new Error('Repeated egress end');
        endedTunnels.add(id);
        tunnels.get(id)?.push(null);
        return;
      }
      if (msg.event !== undefined) {
        if (typeof msg.event !== 'string' || !reportedEvents.has(msg.event)) throw new Error('Unknown environment event');
        warn('Environment ' + msg.event, msg.error);
        return;
      }
      const ack = writeAcks.get(id);
      if (ack && (msg.written !== undefined || msg.error)) {
        writeAcks.delete(id);
        ack.done(msg.written === ack.length ? null : new Error(msg.error ?? 'Incorrect byte count'));
        return;
      }
      const queue = controls.get(id);
      if (queue && ('result' in msg || msg.error)) {
        const done = queue.shift()!;
        if (!queue.length) controls.delete(id);
        done(msg.error ? new Error(msg.error) : null);
        return;
      }
      if (msg.error) {
        requests.get(id)?.fail(new Error(msg.error));
        requests.delete(id);
        return;
      }
    }
    if (channel === 6) {
      if (endedTunnels.has(id)) throw new Error('Egress data after end');
      return push(tunnels.get(id), payload);
    }
    return requests.get(id)?.frame(frame);
  }
  function deliver(frame: EnvFrame) {
    if (!acknowledgedOutput || ![1, 2, 5, 6].includes(frame.channel)) return receive(frame);
    const key = frame.id + '/' + frame.channel;
    if (pendingOutput.has(key)) throw new Error('Unacknowledged environment output');
    pendingOutput.add(key);
    const consumed = () => {
      pendingOutput.delete(key);
      if (!closed) control(frame.id, 'consumed', { channel: frame.channel });
    };
    const result = receive(frame);
    if (result) void result.then(consumed, disconnect);
    else consumed();
  }
  // Keep only the incomplete frame across reads, copying each payload byte once. The header
  // holds the length and the channel, so a frame is refused before its body is allocated.
  const header = Buffer.alloc(5);
  let used = 0;
  let body: Buffer | undefined;
  async function consume(chunk: Buffer) {
    for (let offset = 0; offset < chunk.length;) {
      const target = body ?? header;
      const count = chunk.copy(target, used, offset, offset + target.length - used);
      offset += count;
      used += count;
      if (used !== target.length) continue;
      used = 0;
      if (body) {
        const frame = body;
        body = undefined;
        await deliver({ channel: header[4], id: frame.readUInt32BE(), payload: frame.subarray(4) });
      } else {
        const size = header.readUInt32BE();
        if (size < 5 || size > maxLength) { disconnect(new Error('Invalid frame length')); return; }
        if (header[4] > 6) { disconnect(new Error('Unknown environment channel')); return; }
        if (header[4] === 0 && size > maxControlLength + 5) { disconnect(new Error('Control frame too large')); return; }
        body = Buffer.allocUnsafe(size - 1);
      }
    }
  }
  async function readFrames() {
    for await (const chunk of wire) await consume(chunk);
    if (used || body) throw new Error('Truncated environment frame');
  }
  void readFrames().then(() => disconnect(new Error('Environment disconnected')), disconnect);
  wire.once('error', disconnect);
  wire.once('close', () => { if (!wire.readableEnded) disconnect(new Error('Environment disconnected')); });

  function file<T>(op: string, args: EnvPath & { to?: string }, bytes?: Uint8Array): Promise<T> {
    return new Promise((resolve, reject) => {
      if (bytes && bytes.length > maxLength - 5) throw new RangeError('File exceeds frame limit');
      const id = allocate();
      const answered = awaitReply(op);
      requests.set(id, {
        fail(error) { answered(); reject(error); },
        frame(frame) {
          answered();
          requests.delete(id);
          if (op === 'read' && frame.channel === 4) resolve(frame.payload as T);
          else if (op !== 'read' && frame.channel === 0) resolve(JSON.parse(frame.payload.toString()).result);
          else reject(new Error('Unexpected file response'));
        },
      });
      control(id, op, args);
      if (bytes) send(4, id, Buffer.from(bytes));
    });
  }
  return {
    ...lifecycle,
    async pause() {
      paused = true;
      watchOldest();
      try {
        await lifecycle.pause();
      } catch (error) {
        paused = false;
        watchOldest();
        throw error;
      }
    },
    async resume() {
      await lifecycle.resume();
      paused = false;
      watchOldest();
    },
    ready: () => new Promise<void>((resolve, reject) => {
      command(allocate(), 'attach', error => {
        if (error) { reject(error); return; }
        acknowledgedOutput = true;
        resolve();
      });
    }),
    file: {
      read: path => file<Uint8Array>('read', path),
      write: (path, bytes) => file<void>('write', path, bytes),
      list: path => file<DirEntry[]>('list', path),
      mkdir: path => file<void>('mkdir', path),
      remove: path => file<void>('remove', path),
      digest: path => file<string>('digest', path),
      rename: (path, to) => file<void>('rename', { ...path, to }),
    },
    exec(cmd, opts): ExecSession {
      const id = allocate();
      const stdout = new PassThrough(), stderr = new PassThrough();
      const stdin = opts.stdin ? new Writable({
        write(chunk: Buffer, _enc, done) { data(id, 3, chunk, done); },
        final(done) { command(id, 'closeStdin', done); },
      }) : undefined;
      const exit = new Promise<number>((resolve, reject) => {
        function finish() { stdout.end(); stderr.end(); stdin?.destroy(); requests.delete(id); }
        requests.set(id, {
          fail(error) { finish(); stdout.destroy(); stderr.destroy(); reject(error); },
          async frame({ channel, payload }) {
            if (channel === 1 || channel === 2) {
              const output = channel === 1 ? stdout : stderr;
              if (!output.destroyed && !output.write(payload)) await new Promise<void>(resolve => {
                const resume = () => { output.off('drain', resume); output.off('close', resume); resolve(); };
                output.once('drain', resume).once('close', resume);
              });
            }
            else if (channel === 0) {
              const msg: Control = JSON.parse(payload.toString());
              if (typeof msg.exit === 'number') { finish(); resolve(msg.exit); }
            }
          },
        });
      });
      control(id, 'exec', { ...opts, cmd });
      return { stdin, stdout, stderr, exit, terminate: () => new Promise<void>((resolve, reject) =>
        command(id, 'terminate', error => error ? reject(error) : resolve())) };
    },
    cdp() {
      const id = allocate();
      const stream = duplex(id, 5, 'terminate');
      requests.set(id, {
        fail(error) { requests.delete(id); stream.destroy(error); },
        frame({ channel, payload }) {
          if (channel === 5) return push(stream, payload);
          if (channel === 0) { requests.delete(id); stream.push(null); stream.end(); }
        },
      });
      control(id, 'cdp');
      return stream;
    },
  };
}
