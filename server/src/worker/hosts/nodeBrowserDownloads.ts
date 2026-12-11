import path from 'node:path';
import type { CDPSession } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import type { EnvFiles } from './envFiles';
import type { NodeBrowserInvocation } from './nodeBrowserCatalog';

interface DownloadRecord {
  id: string;
  frameId: string;
  filename: string;
  url: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  time: number;
  size: number;
  path?: string;
  completion: Promise<void>;
  nativeCompleted: boolean;
  nativeFinished: boolean;
  finish(): void;
  cancel(): Promise<unknown>;
  failure?: RuntimeCapabilityFailure;
}
interface Lease {
  invocation: NodeBrowserInvocation;
  loaderId: string;
  claimed?: DownloadRecord;
  arrive(record: DownloadRecord): void;
}

/** Chromium GUIDs and native frame leases own downloads through their original end. */
export async function createNodeBrowserDownloads(options: {
  session: CDPSession;
  browserContextId: string;
  directory: string;
  workspace: string;
  maxBytes: number;
  env: EnvFiles;
  assertDocument(frameId: string, loaderId: string): Promise<void>;
  notifyFailure(error: RuntimeCapabilityFailure): void;
}) {
  const records = new Map<string, DownloadRecord>();
  const leases = new Map<string, Lease>();
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  let failure: RuntimeCapabilityFailure | undefined;
  const observe = (original: Promise<unknown>) => {
    pending.add(original);
    void original.then(() => { pending.delete(original); }, (cause: unknown) => {
      pending.delete(original);
      failure ??= cause instanceof RuntimeCapabilityFailure ? cause
        : new RuntimeCapabilityFailure('Browser download operation failed', { cause });
      options.notifyFailure(failure);
    });
  };
  async function save(record: DownloadRecord, invocation: NodeBrowserInvocation): Promise<void> {
    invocation.signal.throwIfAborted();
    const source = path.posix.join(options.directory, record.id);
    const bytes = await options.env.read(source);
    if (bytes.length !== record.size || bytes.length > options.maxBytes) throw new RuntimeCapabilityFailure('Download size changed');
    const directory = path.posix.join(options.workspace, 'downloads');
    await options.env.makeDirectories(directory);
    invocation.signal.throwIfAborted();
    const target = path.posix.join(directory, `${record.id}-${record.filename}`);
    await options.env.write(target, bytes);
    await options.env.remove(source);
    record.path = target;
  }
  const began = (event: { guid: string; frameId: string; url: string; suggestedFilename: string }) => {
    const lease = leases.get(event.frameId);
    if (closing || !lease || lease.claimed || lease.invocation.signal.aborted) {
      observe(options.session.send('Browser.cancelDownload', { guid: event.guid, browserContextId: options.browserContextId }));
      return;
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(event.guid) || records.has(event.guid)) {
      options.notifyFailure(new RuntimeCapabilityFailure('Chromium download identity is invalid'));
      return;
    }
    const rawName = path.win32.basename(path.posix.basename(event.suggestedFilename));
    const name = rawName.replace(/[\p{Cc}<>:"/\\|?*]/gu, '').replace(/^\.+/, '').slice(0, 180);
    let finish!: () => void;
    const nativeEnd = new Promise<void>(resolve => { finish = resolve; });
    let cancelOriginal: Promise<unknown> | undefined;
    const record: DownloadRecord = {
      id: event.guid, frameId: event.frameId, filename: name || event.guid, url: event.url,
      state: 'progressing', time: Date.now(), size: 0, completion: nativeEnd,
      nativeCompleted: false, nativeFinished: false, finish,
      cancel() {
        if (record.nativeFinished) return Promise.resolve();
        // Chromium finds a download only in the browser context that holds it.
        cancelOriginal ??= options.session.send('Browser.cancelDownload', { guid: record.id, browserContextId: options.browserContextId });
        return cancelOriginal;
      },
    };
    records.set(record.id, record);
    lease.claimed = record;
    const verified = options.assertDocument(event.frameId, lease.loaderId);
    const abort = () => { observe(record.cancel()); };
    const completion = (async () => {
      try {
        await verified;
        await nativeEnd;
        if (record.nativeCompleted) { await save(record, lease.invocation); record.state = 'completed'; }
      } catch (cause) {
        await record.cancel();
        await nativeEnd;
        if (lease.invocation.signal.aborted && cause === lease.invocation.signal.reason) record.state = 'cancelled';
        else {
          record.state = 'interrupted';
          record.failure = new RuntimeCapabilityFailure('Browser download could not be saved', { cause });
          throw record.failure;
        }
      } finally { lease.invocation.signal.removeEventListener('abort', abort); }
    })();
    record.completion = completion;
    lease.invocation.signal.addEventListener('abort', abort, { once: true });
    if (lease.invocation.signal.aborted) abort();
    observe(completion);
    lease.arrive(record);
  };
  const progress = (event: { guid: string; state: string; receivedBytes: number; totalBytes: number }) => {
    const record = records.get(event.guid);
    if (!record) return;
    record.size = event.receivedBytes;
    if (record.size > options.maxBytes || event.totalBytes > options.maxBytes) observe(record.cancel());
    if (event.state === 'completed' || event.state === 'canceled') {
      record.nativeFinished = true;
      record.nativeCompleted = event.state === 'completed';
      if (!record.nativeCompleted) record.state = 'cancelled';
      record.finish();
    }
  };
  options.session.on('Browser.downloadWillBegin', began);
  options.session.on('Browser.downloadProgress', progress);
  await options.session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', browserContextId: options.browserContextId,
    downloadPath: options.directory, eventsEnabled: true });

  function publicRecord(record: DownloadRecord) {
    return { downloadId: record.id, filename: record.filename, url: record.url, state: record.state,
      time: record.time, size: record.size, ...(record.path ? { path: record.path } : {}) };
  }
  async function wait(record: DownloadRecord, timeoutMs: number, signal: AbortSignal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort!: () => void;
    const stopped = new Promise<void>(resolve => {
      abort = () => { observe(record.cancel()); resolve(); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([record.completion, stopped]);
      if (signal.aborted) { await record.completion; signal.throwIfAborted(); }
      if (record.failure) throw record.failure;
      const complete = record.state === 'completed' && record.path !== undefined;
      return { started: true, complete, download: publicRecord(record),
        message: complete ? `Saved to ${record.path}. The file is complete.`
          : record.state === 'progressing' || record.state === 'completed'
            ? 'Still downloading. Call download with action "wait" and this downloadId.'
            : 'The download did not finish. Nothing usable was saved.' };
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
  return Object.freeze({
    list: () => [...records.values()].map(publicRecord),
    arm(frameId: string, loaderId: string, invocation: NodeBrowserInvocation) {
      if (closing || leases.has(frameId)) throw new RuntimeCapabilityFailure('This document already owns a download invocation');
      let arrive!: (record: DownloadRecord) => void;
      const arrived = new Promise<DownloadRecord>(resolve => { arrive = resolve; });
      const lease: Lease = { invocation, loaderId, arrive };
      leases.set(frameId, lease);
      return Object.freeze({ arrived, get claimed() { return lease.claimed; },
        dispose(): void { if (leases.get(frameId) === lease) leases.delete(frameId); } });
    },
    wait(id: string, timeoutMs: number, signal: AbortSignal) {
      const record = records.get(id);
      if (!record) throw new RuntimeCapabilityFailure('This download is unavailable to the execution');
      return wait(record, timeoutMs, signal);
    },
    async cancelAll(): Promise<void> {
      closing = true;
      await Promise.all([...records.values()].filter(record => record.state === 'progressing').map(record => record.cancel()));
    },
    browserClosed(): void {
      closing = true;
      for (const record of records.values()) {
        if (!record.nativeFinished) {
          record.nativeFinished = true;
          record.state = 'cancelled'; record.finish();
        }
      }
    },
    async join(): Promise<void> {
      await Promise.allSettled([...pending]);
      options.session.off('Browser.downloadWillBegin', began);
      options.session.off('Browser.downloadProgress', progress);
      if (failure) throw failure;
    },
  });
}

export type NodeBrowserDownloads = Awaited<ReturnType<typeof createNodeBrowserDownloads>>;
