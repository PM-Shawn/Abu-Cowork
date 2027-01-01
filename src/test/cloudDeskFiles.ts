/**
 * The desktop side of `@/test/cloudDesk` that a test file's mocks use: this computer's files in
 * memory and the app's `cloudConnection` standing for the connection of the current test. It
 * imports nothing a test mocks, so a test may load it in `vi.hoisted`.
 */
import type { CloudConnection } from '@/core/cloud/connection';
import type { ConversationFsPrimitives } from '@/core/session/conversationWriter';
import { createMemoryConversationFs, type MemoryConversationFs } from './conversationWriterMemoryFs';

export interface Desk {
  /** The connection the app's `cloudConnection` stands for in the current test. */
  connection: CloudConnection;
  Connection: typeof CloudConnection;
  fs: MemoryConversationFs;
  /** While set, reading this computer's conversation index waits for it. */
  indexRead: Promise<void> | null;
  /** The reads of the index that waited. */
  indexWaits: number;
  /** Paths whose next write fails as a full disk fails it. */
  fullDisk: Set<string>;
  /** Paths whose next write waits for the promise, as a slow disk makes it wait. */
  heldWrites: Map<string, Promise<void>>;
  /** The paths whose write is waiting. */
  waitingWrites: Set<string>;
  requests: number;
}

export function newDesk(): Desk {
  return {
    connection: undefined as unknown as CloudConnection, Connection: undefined as unknown as typeof CloudConnection,
    fs: createMemoryConversationFs(), indexRead: null, indexWaits: 0, fullDisk: new Set(), heldWrites: new Map(), waitingWrites: new Set(), requests: 0,
  };
}

/** The app's `cloudConnection`, standing for the connection of the current test. */
export function deskConnection(desk: Desk, Connection: typeof CloudConnection): CloudConnection {
  desk.Connection = Connection;
  return new Proxy({} as CloudConnection, {
    get: (_target, key) => {
      const value: unknown = Reflect.get(desk.connection, key, desk.connection);
      return typeof value === 'function' ? value.bind(desk.connection) : value;
    },
  });
}

/** This computer's files, in memory. */
export function deskFiles(desk: Desk): ConversationFsPrimitives {
  return {
    exists: async (path) => {
      if (path.endsWith('/index.json') && desk.indexRead) {
        desk.indexWaits += 1;
        await desk.indexRead;
      }
      return desk.fs.exists(path);
    },
    readTextFile: (path) => desk.fs.readTextFile(path),
    mkdir: (path, options) => desk.fs.mkdir(path, options),
    remove: (path, options) => desk.fs.remove(path, options),
    readDir: (path) => desk.fs.readDir(path),
    stat: (path) => desk.fs.stat(path),
    appendText: (path, data) => desk.fs.appendText(path, data),
    atomicWriteText: async (path, content) => {
      const held = desk.heldWrites.get(path);
      if (held) {
        desk.heldWrites.delete(path);
        desk.waitingWrites.add(path);
        await held;
        desk.waitingWrites.delete(path);
      }
      if (desk.fullDisk.delete(path)) throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
      return desk.fs.atomicWriteText(path, content);
    },
    canonicalPath: (path) => desk.fs.canonicalPath(path),
  };
}
