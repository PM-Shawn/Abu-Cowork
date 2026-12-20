import type { LiveOutput } from '@abu/protocol';

type Watch = (watching: boolean) => Promise<LiveOutput | null>;

export class LiveViewers {
  private readonly workers = new Map<string, Watch>();
  private readonly groups = new Map<string, Set<symbol>>();

  attach(id: string, watch: Watch, started?: (output: LiveOutput) => void) {
    this.workers.set(id, watch);
    const group = this.groups.get(id);
    if (group) {
      void watch(true).then(output => {
        if (output && this.workers.get(id) === watch && this.groups.get(id) === group) started?.({ ...output, frames: [] });
      }, () => console.error('[liveOutput] Could not start viewing worker output'));
    }
    return () => {
      if (this.workers.get(id) === watch) this.workers.delete(id);
    };
  }

  end(id: string) {
    const group = this.groups.get(id);
    if (!group) return;
    this.groups.delete(id);
    group.clear();
    void this.workers.get(id)?.(false).then(undefined, () => console.error('[liveOutput] Could not stop viewing worker output'));
  }

  join(id: string) {
    const group = this.groups.get(id) ?? new Set<symbol>();
    const token = Symbol();
    group.add(token);
    this.groups.set(id, group);
    return {
      id,
      active: () => group.has(token),
      snapshot: this.workers.get(id)?.(true) ?? Promise.resolve(null),
      leave: () => {
        if (group.delete(token) && !group.size) this.end(id);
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
