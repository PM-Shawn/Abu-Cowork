import type { LiveOutput } from '@abu/protocol';

type Watch = (watching: boolean) => Promise<LiveOutput | null>;

export class LiveViewers {
  private readonly workers = new Map<string, Watch>();
  private readonly counts = new Map<string, number>();

  attach(id: string, watch: Watch, started?: (output: LiveOutput) => void) {
    this.workers.set(id, watch);
    if (this.counts.has(id)) {
      void watch(true).then(output => {
        if (output && this.workers.get(id) === watch) started?.({ ...output, frames: [] });
      }, () => console.error('[liveOutput] Could not start viewing worker output'));
    }
    return () => {
      if (this.workers.get(id) === watch) this.workers.delete(id);
    };
  }

  join(id: string) {
    this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
    return {
      id,
      snapshot: this.workers.get(id)?.(true) ?? Promise.resolve(null),
      leave: () => {
        const count = this.counts.get(id)!;
        if (count > 1) this.counts.set(id, count - 1);
        else {
          this.counts.delete(id);
          void this.workers.get(id)?.(false).then(undefined, () => console.error('[liveOutput] Could not stop viewing worker output'));
        }
      },
    };
  }
}

/** Drop whole numbered events before they can enter the session writer's queue. */
export class OutputWriter {
  private bytes = 0;
  private readonly write: (line: string) => Promise<void>;
  constructor(write: (line: string) => Promise<void>) { this.write = write; }

  send(line: string) {
    const size = Buffer.byteLength(line);
    if (this.bytes + size > 256 * 1024) return;
    this.bytes += size;
    void this.write(line).finally(() => { this.bytes -= size; });
  }
}
