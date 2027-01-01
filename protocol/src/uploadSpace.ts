/** Files are sent in chunks of 4 MiB, each named by its sha256 (tech plan §11.1). */
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
/** What one file, link or folder of an upload takes on the server's disk beside its bytes. */
export const UPLOAD_ENTRY_BYTES = 4096;

/** The fields of a manifest entry the space of an upload depends on. */
export interface UploadSpaceEntry {
  kind: 'file' | 'symlink';
  path: string;
  size: number;
  chunks: readonly string[];
}

/** The size of each chunk of a folder. A digest named with two sizes is refused. */
export function uploadChunkSizes(files: readonly UploadSpaceEntry[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const file of files) {
    file.chunks.forEach((digest, index) => {
      const size = Math.min(UPLOAD_CHUNK_BYTES, file.size - index * UPLOAD_CHUNK_BYTES);
      const named = sizes.get(digest);
      if (named !== undefined && named !== size) throw new Error(`The chunk ${digest} is named with two sizes`);
      sizes.set(digest, size);
    });
  }
  return sizes;
}

/**
 * The space a folder still needs on the server, `received` being the chunks the server holds.
 * The server puts each file together by moving its chunks into it, so a received chunk needs no
 * more space. What is needed: the chunks not received yet, a copy for every further place a
 * chunk is used, one chunk while a file of several chunks is put together, and an entry for
 * every file, link and folder (the folder itself included). The computer checks this before
 * sending and the server before putting the folder together.
 */
export function uploadSpaceNeeded(files: readonly UploadSpaceEntry[], received: ReadonlySet<string>): number {
  const sizes = uploadChunkSizes(files);
  let needed = 0;
  for (const [digest, size] of sizes) if (!received.has(digest)) needed += size;
  const uses = new Map<string, number>();
  let severalChunks = false;
  const folders = new Set<string>();
  for (const file of files) {
    for (const digest of file.chunks) uses.set(digest, (uses.get(digest) ?? 0) + 1);
    if (file.chunks.length > 1) severalChunks = true;
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth++) folders.add(parts.slice(0, depth).join('/'));
  }
  for (const [digest, count] of uses) needed += (count - 1) * sizes.get(digest)!;
  if (severalChunks) needed += UPLOAD_CHUNK_BYTES;
  return needed + (files.length + folders.size + 1) * UPLOAD_ENTRY_BYTES;
}
