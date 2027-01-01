/**
 * The deletes of conversations that are under way, whichever place started them (a row menu of the
 * sidebar, 占用空间 in 设置 → 云端): one conversation has one delete at a time, from its question
 * to its end. A delete holds the id of the conversation on this computer and, for a conversation in
 * the cloud, the server's id of it, which differ for a cloud task this computer sent.
 */
export interface DeleteClaim {
  /** Holds one more id of the same conversation; false when another delete holds it, and then this one stops. */
  also(id: string): boolean;
  /** The delete has ended, with whether the conversation was deleted: its ids are free again. */
  release(deleted: boolean): void;
}

const underWay = new Map<string, Promise<boolean>>();

/** The delete under way that holds `id`: resolves, once it has ended, with whether it deleted the conversation. */
export function deleteUnderWay(id: string): Promise<boolean> | undefined {
  return underWay.get(id);
}

/** Starts a delete of the conversation `id`; undefined while another delete holds it. */
export function claimDelete(id: string): DeleteClaim | undefined {
  if (underWay.has(id)) return undefined;
  let end: (deleted: boolean) => void = () => {};
  const ended = new Promise<boolean>((resolve) => { end = resolve; });
  const held = new Set([id]);
  underWay.set(id, ended);
  return {
    also(other) {
      if (held.has(other)) return true;
      if (underWay.has(other)) return false;
      held.add(other);
      underWay.set(other, ended);
      return true;
    },
    release(deleted) {
      for (const key of held) underWay.delete(key);
      end(deleted);
    },
  };
}
