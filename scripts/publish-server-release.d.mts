export interface ReleaseStorage {
  read(name: string, destination: string): Promise<boolean>;
  write(name: string, source: string, options: { immutable: boolean }): Promise<void>;
  remove(name: string): Promise<void>;
  readableByPages(name: string): Promise<boolean>;
}
export function filesOf(manifest: { version: string; files: Record<string, unknown> }): { versioned: string[]; current: string[] };
export function publishServerRelease(directory: string, storage: ReleaseStorage, scratch: string): Promise<void>;
