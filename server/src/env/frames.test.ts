import { duplexPair } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachEnvironment, decodeFrames, encodeFrame, replyDeadlineMs } from './frames';
import { EgressProxy } from './egressProxy';

function fixture(proxy = new EgressProxy('task-a')) {
  const [wire, fromGuest] = duplexPair();
  const lifecycle = { pause: vi.fn(), resume: vi.fn(), reclaim: vi.fn(), destroy: vi.fn(), memoryCurrent: vi.fn(), refreshSkills: vi.fn() };
  const requests: ReturnType<typeof decodeFrames>['frames'] = [];
  const received = new EventEmitter();
  fromGuest.on('data', bytes => { requests.push(...decodeFrames(bytes).frames); received.emit('frame'); });
  async function waitFor(count: number) { while (requests.length < count) await once(received, 'frame'); }
  const env = attachEnvironment(wire, lifecycle, proxy);
  const send = (channel: number, id: number, payload: string) => fromGuest.write(encodeFrame({ channel, id, payload: Buffer.from(payload) }));
  return { env, requests, send, fromGuest, waitFor };
}

it('multiplexes command output, file bytes, same-root renames and failures', async () => {
  const { env, requests, send, waitFor } = fixture();
  const job = env.exec(['echo', 'ok'], { cwd: '/', env: {} });
  const result = env.file.read({ root: 'home', path: 'report' });
  const rename = env.file.rename({ root: 'workspace', path: 'a' }, 'b');
  await waitFor(3);
  const [execId, readId, renameId] = requests.map(r => r.id);
  expect(JSON.parse(requests[2].payload.toString())).toEqual({ op: 'rename', root: 'workspace', path: 'a', to: 'b' });
  send(1, execId, 'ok');
  send(4, readId, 'report');
  send(0, renameId, '{"error":"denied"}');
  send(0, execId, '{"exit":3}');
  await expect(rename).rejects.toThrow('denied');
  expect(Buffer.from(await result).toString()).toBe('report');
  expect(await text(job.stdout)).toBe('ok');
  expect(await job.exit).toBe(3);
});

it('rejects pending operations when envd disconnects', async () => {
  const { env, fromGuest } = fixture();
  const result = env.file.digest({ root: 'home', path: 'file' });
  fromGuest.end();
  await expect(result).rejects.toThrow();
});

it.each(['open first', 'ack first'])('keeps the environment connected at the tunnel limit (%s)', async order => {
  const proxy = new EgressProxy('limit');
  const streams: import('node:stream').Duplex[] = [];
  vi.spyOn(proxy, 'accept').mockImplementation(stream => { streams.push(stream); });
  const { env, requests, send, waitFor, fromGuest } = fixture(proxy);
  const first = 0x80000000;
  for (let n = 0; n < 128; n++) send(0, first + n, '{"event":"egressOpen"}');
  async function probe() {
    const count = requests.length;
    const result = env.file.read({ root: 'workspace', path: 'note' });
    await waitFor(count + 1);
    send(4, requests[count].id, 'available');
    expect(Buffer.from(await result).toString()).toBe('available');
  }
  await probe();
  expect(streams).toHaveLength(128);
  streams[0].destroy();
  await waitFor(2);
  expect(JSON.parse(requests[1].payload.toString()).op).toBe('closeEgress');
  if (order === 'ack first') send(0, first, '{"result":null}');
  send(0, first + 128, '{"event":"egressOpen"}');
  if (order === 'open first') send(0, first, '{"result":null}');
  await probe();
  expect(streams).toHaveLength(129);
  fromGuest.end();
});

it('counts tunnels that wait for their close reply against the tunnel limit', async () => {
  const proxy = new EgressProxy('closing');
  const streams: import('node:stream').Duplex[] = [];
  vi.spyOn(proxy, 'accept').mockImplementation(stream => { streams.push(stream); });
  const { env, requests, send, waitFor } = fixture(proxy);
  const first = 0x80000000;
  for (let n = 0; n < 128; n++) send(0, first + n, '{"event":"egressOpen"}');
  const probe = env.file.read({ root: 'workspace', path: 'note' });
  await waitFor(1);
  send(4, requests[0].id, 'available');
  await probe;
  const pending = env.file.read({ root: 'workspace', path: 'note' });
  streams[0].destroy();
  streams[1].destroy();
  await waitFor(4);
  // envd frees a slot before it writes the close reply, so one tunnel above its own limit is in order.
  send(0, first + 128, '{"event":"egressOpen"}');
  send(0, first + 129, '{"event":"egressOpen"}');
  await expect(pending).rejects.toThrow('Invalid egress stream');
  expect(streams).toHaveLength(129);
  expect(streams.every(stream => stream.destroyed)).toBe(true);
});

describe('reply deadline', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const settled = async (promise: Promise<unknown>) => {
    let state = 'pending';
    promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
    await vi.advanceTimersByTimeAsync(0);
    return state;
  };

  it('gives each queued file request the full period after the request before it was answered', async () => {
    const { env, requests, send, waitFor } = fixture();
    const first = env.file.read({ root: 'home', path: 'first' });
    const second = env.file.digest({ root: 'home', path: 'second' });
    await waitFor(2);
    await vi.advanceTimersByTimeAsync(replyDeadlineMs - 1);
    send(4, requests[0].id, 'first');
    expect(Buffer.from(await first).toString()).toBe('first');
    await vi.advanceTimersByTimeAsync(replyDeadlineMs - 1);
    expect(await settled(second)).toBe('pending');
    const failure = expect(second).rejects.toThrow('Environment did not answer digest');
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    await expect(env.file.list({ root: 'home', path: '' })).rejects.toThrow('did not answer digest');
  });

  it('stops counting while the environment is paused', async () => {
    const { env, waitFor } = fixture();
    const pending = env.file.list({ root: 'home', path: '' });
    await waitFor(1);
    await vi.advanceTimersByTimeAsync(replyDeadlineMs - 1);
    await env.pause();
    await vi.advanceTimersByTimeAsync(replyDeadlineMs * 10);
    expect(await settled(pending)).toBe('pending');
    await env.resume();
    await vi.advanceTimersByTimeAsync(replyDeadlineMs - 1);
    expect(await settled(pending)).toBe('pending');
    const failure = expect(pending).rejects.toThrow('Environment did not answer list');
    await vi.advanceTimersByTimeAsync(1);
    await failure;
  });

  it('disconnects an environment that leaves a tunnel close unanswered', async () => {
    const proxy = new EgressProxy('unanswered');
    const streams: import('node:stream').Duplex[] = [];
    vi.spyOn(proxy, 'accept').mockImplementation(stream => { streams.push(stream); });
    const { env, requests, send, waitFor } = fixture(proxy);
    send(0, 0x80000001, '{"event":"egressOpen"}');
    const probe = env.file.read({ root: 'workspace', path: 'note' });
    await waitFor(1);
    send(4, requests[0].id, 'available');
    await probe;
    streams[0].destroy();
    await waitFor(2);
    expect(JSON.parse(requests[1].payload.toString())).toEqual({ op: 'closeEgress' });
    await vi.advanceTimersByTimeAsync(replyDeadlineMs);
    await expect(env.file.read({ root: 'workspace', path: 'note' })).rejects.toThrow('Environment did not answer closeEgress');
  });

  it('disconnects an environment that leaves a terminate request unanswered', async () => {
    const { env, waitFor } = fixture();
    const job = env.exec(['sleep', '60'], { cwd: '/', env: {} });
    const exit = expect(job.exit).rejects.toThrow('Environment did not answer terminate');
    await waitFor(1);
    const terminated = expect(job.terminate()).rejects.toThrow('Environment did not answer terminate');
    await waitFor(2);
    await vi.advanceTimersByTimeAsync(replyDeadlineMs);
    await terminated;
    await exit;
  });
});

describe('unsolicited environment messages', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 0 }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('reports known events as short single-line warnings at a limited rate', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const { env, requests, send, waitFor } = fixture();
    async function roundTrip() {
      const count = requests.length;
      const result = env.file.read({ root: 'workspace', path: 'note' });
      await waitFor(count + 1);
      send(4, requests[count].id, 'available');
      await result;
    }
    send(0, 0, JSON.stringify({ event: 'egressAcceptRetry', error: 'line one\r\n\u001b[31mline two\u0000' + 'A'.repeat(60_000) }));
    await roundTrip();
    expect(warning).toHaveBeenCalledTimes(1);
    const [first] = warning.mock.calls[0] as [string];
    expect(first).toBe(('Environment egressAcceptRetry: line one   [31mline two ' + 'A'.repeat(300)).slice(0, 256));
    for (const event of ['egressRejected', 'egressResourceWait', 'egressConnectionError', 'egressListenerError']) {
      for (let n = 0; n < 5; n++) send(0, 0x80000005, JSON.stringify({ event, error: 'again' }));
    }
    await roundTrip();
    expect(warning).toHaveBeenCalledTimes(10);
    vi.setSystemTime(60_000);
    send(0, 0, '{"event":"egressListenerError"}');
    await roundTrip();
    expect(warning).toHaveBeenCalledTimes(11);
    expect(warning.mock.calls[10][0]).toBe('Environment egressListenerError (11 earlier messages dropped)');
  });

  it.each([
    ['an unknown event', '{"event":"egressOpened"}', 'Unknown environment event'],
    ['an event that is no text', '{"event":7}', 'Unknown environment event'],
    ['an event larger than 64 KiB', JSON.stringify({ event: 'egressAcceptRetry', error: 'A'.repeat(64 * 1024) }), 'Unsolicited control frame too large'],
  ])('disconnects an environment that sends %s', async (_name, payload, message) => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const { env, send, waitFor } = fixture();
    const pending = env.file.read({ root: 'home', path: 'doc' });
    await waitFor(1);
    send(0, 0, payload);
    await expect(pending).rejects.toThrow(message);
    expect(warning).not.toHaveBeenCalled();
  });

  it('accepts a directory listing above 64 KiB and refuses a control frame above 16 MiB by its header', async () => {
    const { env, requests, fromGuest, send, waitFor } = fixture();
    const listing = env.file.list({ root: 'home', path: '' });
    await waitFor(1);
    const entries = Array.from({ length: 1000 }, (_, n) => ({ name: 'n'.repeat(200) + n, kind: 'file' }));
    send(0, requests[0].id, JSON.stringify({ result: entries }));
    expect(await listing).toEqual(entries);
    const pending = env.file.read({ root: 'home', path: 'doc' });
    await waitFor(2);
    const header = Buffer.alloc(5);
    header.writeUInt32BE(16 * 2 ** 20 + 6);
    fromGuest.write(header);
    await expect(pending).rejects.toThrow('Control frame too large');
  });

  it('keeps the 64 MiB limit for file bytes', async () => {
    const { env, requests, fromGuest, send, waitFor } = fixture();
    const pending = env.file.read({ root: 'home', path: 'doc' });
    await waitFor(1);
    const bytes = Buffer.alloc(17 * 2 ** 20, 1);
    fromGuest.write(encodeFrame({ channel: 4, id: requests[0].id, payload: bytes }));
    expect(Buffer.from(await pending).equals(bytes)).toBe(true);
    const next = env.file.read({ root: 'home', path: 'doc' });
    await waitFor(2);
    const header = Buffer.alloc(5);
    header.writeUInt32BE(64 * 2 ** 20 + 6);
    header[4] = 4;
    fromGuest.write(header);
    await expect(next).rejects.toThrow('Invalid frame length');
    send(0, 0, '{}');
  });
});

it('streams acknowledged stdin and CDP using the assigned request IDs', async () => {
  const { env, requests, send, waitFor } = fixture();
  const job = env.exec(['cat'], { cwd: '/', env: {}, stdin: true });
  job.stdin!.end('hello');
  await waitFor(2);
  const id = requests[0].id;
  expect(requests[1]).toMatchObject({ id, channel: 3, payload: Buffer.from('hello') });
  send(0, id, '{"written":5}');
  await waitFor(3);
  expect(JSON.parse(requests[2].payload.toString())).toEqual({ op: 'closeStdin' });
  send(0, id, '{"result":null}');
  send(0, id, '{"exit":0}');
  expect(await job.exit).toBe(0);
  const browser = env.cdp();
  browser.write('query');
  await waitFor(5);
  const browserId = requests[3].id;
  expect(requests[4]).toMatchObject({ id: browserId, channel: 5 });
  send(0, browserId, '{"written":5}');
  send(5, browserId, 'answer');
  send(0, browserId, '{"exit":0}');
  expect(await text(browser)).toBe('answer');
});

it('gives a failed write to the input and still reports the exit code of the command', async () => {
  const { env, requests, send, waitFor } = fixture();
  const job = env.exec(['head', '-c', '1'], { cwd: '/', env: {}, stdin: true });
  const failed = once(job.stdin!, 'error');
  job.stdin!.end('hello');
  await waitFor(2);
  const id = requests[0].id;
  send(0, id, '{"error":"Broken pipe (os error 32)"}');
  expect((await failed)[0]).toMatchObject({ message: 'Broken pipe (os error 32)' });
  send(1, id, 'h');
  send(0, id, '{"exit":0}');
  expect(await text(job.stdout)).toBe('h');
  expect(await job.exit).toBe(0);
});

it('fails a command with input that the environment could not start', async () => {
  const { env, requests, send, waitFor } = fixture();
  const job = env.exec(['/missing'], { cwd: '/', env: {}, stdin: true });
  const failed = once(job.stdin!, 'error');
  job.stdin!.end('hello');
  await waitFor(2);
  const id = requests[0].id;
  // envd answers the launch, then the input that arrives for a program it does not have.
  send(0, id, '{"error":"No such file or directory (os error 2)"}');
  send(0, id, '{"error":"Unknown input stream"}');
  expect((await failed)[0]).toMatchObject({ message: 'No such file or directory (os error 2)' });
  await expect(job.exit).rejects.toThrow('Unknown input stream');
});

it('delivers the proxy response and closes the guest tunnel after its final acknowledgement', async () => {
  const proxy = new EgressProxy('refused', { subnets: [], resolve: async () => [], connect: vi.fn() });
  const { requests, send, waitFor } = fixture(proxy);
  const id = 0x80000001;
  send(0, id, '{"event":"egressOpen"}');
  send(6, id, 'CONNECT private.test:443 HTTP/1.1\r\nHost: private.test\r\n\r\n');
  await waitFor(1);
  expect(requests[0].channel).toBe(6);
  expect(requests[0].payload.toString()).toContain('403 Forbidden');
  send(0, id, JSON.stringify({ written: requests[0].payload.length }));
  await waitFor(2);
  expect(JSON.parse(requests[1].payload.toString())).toEqual({ op: 'closeEgress' });
  send(0, id, '{"result":null}');
  send(0, id, '{"event":"egressEnd"}');
});

const refusedConnect = 'CONNECT 10.0.0.1:80 HTTP/1.1\r\nHost: 10.0.0.1:80\r\n\r\n';

it('closes one tunnel when the environment reports a failed write and keeps the others', async () => {
  const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  const proxy = new EgressProxy('reset', { subnets: [], resolve: async () => [], connect: vi.fn() });
  const { env, requests, send, waitFor } = fixture(proxy);
  const [failed, other] = [0x80000001, 0x80000002];
  send(0, failed, '{"event":"egressOpen"}');
  send(0, other, '{"event":"egressOpen"}');
  send(6, failed, refusedConnect);
  await waitFor(1);
  expect(requests[0]).toMatchObject({ id: failed, channel: 6 });
  // The task reset its connection: envd cannot deliver the refusal.
  send(0, failed, '{"error":"Broken pipe (os error 32)"}');
  await waitFor(2);
  expect(requests[1]).toMatchObject({ id: failed, channel: 0 });
  expect(JSON.parse(requests[1].payload.toString())).toEqual({ op: 'closeEgress' });
  send(0, failed, '{"result":null}');
  // Bytes and the end that envd read before it handled closeEgress arrive after its reply.
  send(6, failed, 'late');
  send(0, failed, '{"event":"egressEnd"}');
  send(6, other, refusedConnect);
  await waitFor(3);
  expect(requests[2]).toMatchObject({ id: other, channel: 6 });
  expect(requests[2].payload.toString()).toContain('403 Forbidden');
  const file = env.file.read({ root: 'workspace', path: 'note' });
  await waitFor(4);
  send(4, requests[3].id, 'available');
  expect(Buffer.from(await file).toString()).toBe('available');
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('Broken pipe'));
  warning.mockRestore();
});

it.each(['data', 'a second end'])('disconnects an environment that sends %s after the end of a tunnel', async kind => {
  const proxy = new EgressProxy('ended');
  const streams: import('node:stream').Duplex[] = [];
  vi.spyOn(proxy, 'accept').mockImplementation(stream => { streams.push(stream); });
  const { env, requests, send, waitFor } = fixture(proxy);
  const pending = env.file.read({ root: 'home', path: 'doc' });
  await waitFor(1);
  const id = 0x80000001;
  send(0, id, '{"event":"egressOpen"}');
  send(0, id, '{"event":"egressEnd"}');
  if (kind === 'data') send(6, id, 'x');
  else send(0, id, '{"event":"egressEnd"}');
  await expect(pending).rejects.toThrow(kind === 'data' ? 'Egress data after end' : 'Repeated egress end');
  expect(streams).toHaveLength(1);
  expect(streams[0].destroyed).toBe(true);
  expect(requests).toHaveLength(1);
});

it.each(['null', '{'])('rejects pending requests on an invalid control frame %s', async payload => {
  const { env, requests, send, waitFor } = fixture();
  const pending = env.file.read({ root: 'home', path: 'doc' });
  await waitFor(1);
  send(0, requests[0].id, payload);
  await expect(pending).rejects.toThrow();
});

it('continues serving file requests while a command is waiting for its output to drain', async () => {
  const { env, requests, send, waitFor } = fixture();
  const ready = env.ready();
  await waitFor(1);
  send(0, requests[0].id, '{"result":null}');
  await ready;
  const task = env.exec(['report'], { cwd: '/', env: {} });
  const file = env.file.read({ root: 'home', path: 'name' });
  await waitFor(3);
  const id = requests[1].id;
  send(1, id, 'a'.repeat(128 * 1024));
  send(4, requests[2].id, 'available');
  expect(Buffer.from(await file).toString()).toBe('available');
  const output = text(task.stdout);
  await waitFor(4);
  expect(JSON.parse(requests[3].payload.toString())).toEqual({ op: 'consumed', channel: 1 });
  send(0, id, '{"exit":0}');
  expect((await output).length).toBe(128 * 1024);
  expect(await task.exit).toBe(0);
});
