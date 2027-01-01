/**
 * Declarations for `build-worker.mjs`, imported by the worker integration
 * test (`server/src/worker/worker.integration.test.ts`), which builds the
 * real worker bundle before it starts worker processes.
 */
import type { Metafile } from 'esbuild';

/** Bundles `server/src/worker/main.ts` into `outfile` and refuses desktop-only modules. */
export function buildWorker(options: { outfile: string; entry?: string }): Promise<Metafile>;
