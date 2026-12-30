declare module '*/electron/projectHost.cjs' {
  type FileTransfer = { from: string; path: string; sha256: string; rename: boolean };
  type Confirmation = { filename: string; identity: string; digest: string };
  export function createProjectHost(options: {
    home: string;
    verifyCopy?: (path: string, from: string) => boolean | undefined;
    shouldCopy: (file: Pick<FileTransfer, 'from' | 'path'>) => boolean | 'replace';
    onTransfer: (file: FileTransfer) => Promise<void>;
  }): {
    start(paths: string[]): Promise<void>;
    projectAssignments(): Promise<{ key: string; folder: string; owns: boolean }[]>;
    requireReady(): Promise<void>;
    bindCopies(workspacePath: string, copies: {
      filename: string; folder: string; filenameHash: string; sha256: string;
    }[]): Promise<void>;
    trackRename(workspacePath: string, from: string, to: string): Promise<void>;
    memory(command: 'memory_snapshot', args: { workspacePath: string; filename: string }): Promise<Confirmation | undefined>;
    delete(request: { workspacePath: string; target: string; confirmed: Confirmation[] }): Promise<number>;
  };
}

declare module '*/electron/privateMemory.cjs' {
  type Entry = import('@/core/memdir/memoryEntry').MemoryEntry;
  export function makePrivate(root: string, filename: string, entry: Entry, checkpoint: () => void,
    track: (from: string, to: string) => Promise<void>, replacement: Entry, edit: true): Promise<string>;
}
