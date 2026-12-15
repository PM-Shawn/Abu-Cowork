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
  /** Set once the file Chromium wrote could not be removed: it stays in the task environment. */
  sourceKept?: true;
  sourceRemoval?: Promise<void>;
  completion: Promise<void>;
  nativeCompleted: boolean;
  nativeFinished: boolean;
  finish(): void;
  cancel(): Promise<unknown>;
}
interface Lease {
  invocation: NodeBrowserInvocation;
  /** The document whose downloads are the action's; it moves to the document a navigation of the action committed. */
  loaderId: string;
  claimed?: DownloadRecord;
  arrive(record: DownloadRecord): void;
  /** Resolved once the action has settled which document is its own. */
  decided: Promise<void>;
  decide(): void;
  /** Set once the action ended: the lease still claims a download that begins before it expires. */
  expiry?: ReturnType<typeof setTimeout>;
}

/** How long after an action ends a download its document begins is still the action's: a script or a slow answer starts it late. */
export const DOWNLOAD_CLAIM_MS = 3_000;

/** The website a download came from; a `blob:` address names the site that made the file. */
function downloadOrigin(url: string): string | null {
  return URL.canParse(url) ? new URL(url).origin : null;
}

/**
 * Chromium GUIDs and native frame leases own downloads through their original end. A download that begins in a page
 * the person holds during a takeover is the person's: it is saved for the task when an input of the person claims it,
 * and cancelled otherwise.
 */
export async function createNodeBrowserDownloads(options: {
  session: CDPSession;
  browserContextId: string;
  directory: string;
  workspace: string;
  maxBytes: number;
  env: EnvFiles;
  /** Whether the frame still shows the document `loaderId` names. */
  sameDocument(frameId: string, loaderId: string): Promise<boolean>;
  /**
   * For a frame of a page the person holds in a takeover: the run's signal when an input of the person claims the
   * download, and null when none does. Undefined for a page the person does not hold.
   */
  personDownload(frameId: string): AbortSignal | null | undefined;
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
  /** Writes the file Chromium finished into the task folder; `record.path` names it once it is written. */
  async function save(record: DownloadRecord, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const bytes = await options.env.read(sourceOf(record));
    if (bytes.length !== record.size || bytes.length > options.maxBytes) throw new RuntimeCapabilityFailure('Download size changed');
    const directory = path.posix.join(options.workspace, 'downloads');
    await options.env.makeDirectories(directory);
    signal.throwIfAborted();
    const target = path.posix.join(directory, `${record.id}-${record.filename}`);
    await options.env.write(target, bytes);
    record.path = target;
  }
  function sourceOf(record: DownloadRecord): string {
    return path.posix.join(options.directory, record.id);
  }
  /**
   * Removes the file Chromium wrote for `record`, once, whether or not it reached the task folder. A file that stays
   * is reported with the download (`sourceKept`); what the download came to stands.
   */
  function removeSource(record: DownloadRecord): Promise<void> {
    record.sourceRemoval ??= options.env.remove(sourceOf(record)).then(undefined, (cause: unknown) => {
      record.sourceKept = true;
      console.error('[browser] The browser copy of a download could not be removed', cause instanceof Error ? cause.message : String(cause));
    });
    return record.sourceRemoval;
  }
  const began = (event: { guid: string; frameId: string; url: string; suggestedFilename: string }) => {
    // A page the person holds is theirs: no lease of an earlier action of the model claims its downloads.
    const person = options.personDownload(event.frameId);
    const found = person === undefined ? leases.get(event.frameId) : undefined;
    const lease = found && !found.claimed && !found.invocation.signal.aborted ? found : undefined;
    const signal = person === undefined ? lease?.invocation.signal : person;
    if (closing || (signal === undefined && person !== null) || signal?.aborted) {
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
    /** Ends the download with nothing saved for the task, and removes what Chromium already wrote. */
    const discard = async () => {
      record.state = 'cancelled';
      await record.cancel();
      await nativeEnd;
      if (record.nativeCompleted) await removeSource(record);
    };
    if (!signal) {
      // The person's page began it, and no input of the person claims it.
      const discarded = discard();
      record.completion = discarded;
      observe(discarded);
      return;
    }
    // The person's page is theirs to move; a model action's download belongs to the document the action reached, which
    // is known once the action has settled where it went.
    const verified = lease ? lease.decided.then(() => options.sameDocument(event.frameId, lease.loaderId)) : Promise.resolve(true);
    const abort = () => { observe(record.cancel()); };
    const completion = (async () => {
      try {
        const origin = downloadOrigin(record.url);
        // A check of the document that could not be made leaves the download unsaved: the action gets it as its failure.
        const owned = origin ? (await Promise.allSettled([verified]))[0] : undefined;
        if (!owned || (owned.status === 'fulfilled' && !owned.value)) {
          // Another document of the frame or an unparseable address began it: it is no result of the action.
          console.error('[browser] Cancelled a download another document began', origin ?? 'unknown origin');
          return await discard();
        }
        if (lease) {
          // The first download the action's document begins is the action's; a later one is cancelled.
          if (lease.claimed) return await discard();
          lease.claimed = record;
          lease.arrive(record);
        }
        if (owned.status === 'rejected') throw owned.reason;
        await nativeEnd;
        if (record.nativeCompleted) {
          await save(record, signal);
          record.state = 'completed';
          await removeSource(record);
        }
      } catch (cause) {
        await record.cancel();
        await nativeEnd;
        if (signal.aborted && cause === signal.reason) record.state = 'cancelled';
        else {
          // The file did not reach the task folder. The download ends as interrupted, which the tool that
          // waits for it reports as its failed result; the browser and the task go on.
          record.state = 'interrupted';
          console.error('[browser] A download could not be saved', cause instanceof Error ? cause.message : String(cause));
        }
        // What Chromium wrote leaves the task environment with the download.
        if (record.nativeCompleted) await removeSource(record);
      } finally { signal.removeEventListener('abort', abort); }
    })();
    record.completion = completion;
    signal.addEventListener('abort', abort, { once: true });
    observe(completion);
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
      const complete = record.state === 'completed' && record.path !== undefined;
      const running = record.state === 'progressing' || record.state === 'completed';
      // A download that ended without its file is a failed action; one still running is not.
      const outcome = complete ? `Saved to ${record.path}. The file is complete.`
        : running ? 'Still downloading. Call download with action "wait" and this downloadId.'
          : 'The download did not finish. Nothing usable was saved.';
      return { ...(complete || running ? {} : { success: false }), started: true, complete, download: publicRecord(record),
        message: record.sourceKept ? `${outcome} The copy the browser downloaded first could not be removed.` : outcome };
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
  return Object.freeze({
    list: () => [...records.values()].map(publicRecord),
    /**
     * Gives the next download the document `loaderId` of frame `frameId` begins to `invocation`; a download another
     * document begins is cancelled. `settle` tells, once the action has run, the document a navigation of the action
     * committed, whose downloads are then the action's instead. Disposed when the action ends, the lease still claims
     * a download that begins within `DOWNLOAD_CLAIM_MS`, unless another action of the frame arms its own first.
     */
    arm(frameId: string, loaderId: string, invocation: NodeBrowserInvocation) {
      const previous = leases.get(frameId);
      if (closing || (previous && previous.expiry === undefined)) throw new RuntimeCapabilityFailure('This document already owns a download invocation');
      clearTimeout(previous?.expiry);
      let arrive!: (record: DownloadRecord) => void;
      const arrived = new Promise<DownloadRecord>(resolve => { arrive = resolve; });
      const decision = Promise.withResolvers<void>();
      const lease: Lease = { invocation, loaderId, arrive, decided: decision.promise, decide: decision.resolve };
      let key = frameId;
      leases.set(key, lease);
      return Object.freeze({ arrived, get claimed() { return lease.claimed; },
        settle(next?: { frameId: string; loaderId: string }): void {
          const other = next && next.frameId !== key ? leases.get(next.frameId) : undefined;
          // A frame whose own action still runs keeps its lease.
          if (next && leases.get(key) === lease && lease.expiry === undefined && (!other || other.expiry !== undefined)) {
            if (next.frameId !== key) {
              clearTimeout(other?.expiry);
              leases.delete(key);
              key = next.frameId;
              leases.set(key, lease);
            }
            lease.loaderId = next.loaderId;
          }
          lease.decide();
        },
        dispose(): void {
          lease.decide();
          if (leases.get(key) !== lease || lease.expiry !== undefined) return;
          lease.expiry = setTimeout(() => { if (leases.get(key) === lease) leases.delete(key); }, DOWNLOAD_CLAIM_MS);
        } });
    },
    wait(id: string, timeoutMs: number, signal: AbortSignal) {
      const record = records.get(id);
      if (!record) throw new RuntimeCapabilityFailure('This download is unavailable to the execution');
      return wait(record, timeoutMs, signal);
    },
    async cancelAll(): Promise<void> {
      closing = true;
      for (const lease of leases.values()) clearTimeout(lease.expiry);
      await Promise.all([...records.values()].filter(record => record.state === 'progressing').map(record => record.cancel()));
    },
    browserClosed(): void {
      closing = true;
      for (const lease of leases.values()) clearTimeout(lease.expiry);
      for (const record of records.values()) {
        if (!record.nativeFinished) {
          record.nativeFinished = true;
          record.state = 'cancelled'; record.finish();
        }
      }
    },
    async join(): Promise<void> {
      for (const lease of leases.values()) clearTimeout(lease.expiry);
      await Promise.allSettled([...pending]);
      options.session.off('Browser.downloadWillBegin', began);
      options.session.off('Browser.downloadProgress', progress);
      if (failure) throw failure;
    },
  });
}

export type NodeBrowserDownloads = Awaited<ReturnType<typeof createNodeBrowserDownloads>>;
