import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StageMemoryChange } from '@/core/memdir/write';
import type { ToolDefinition } from '@/types';
import { format, getI18n } from '@/i18n';
import { daemonMethods } from '@abu/protocol/worker';
import { recallLimits, resultCount } from '@abu/protocol/tool-limits';
import { updateMemoryTool } from '@/core/tools/definitions/memoryToolSpecs';
import { createRecallTool, readMemoryTool, recallTokens } from '@/core/tools/definitions/recallSpecs';
import { validMemoryFilename } from '../../../../sidecar/src/memoryTarget';
import { currentRuntimeHost } from '../../../../sidecar/src/runtimeHostContext';
import { _resetScanCache } from '../../../../sidecar/src/shims/memdirScan';
import type { DaemonChannel } from '../daemonChannel';

export { memoryTarget, validMemoryFilename } from '../../../../sidecar/src/memoryTarget';

// Queue calls in this process before taking the cross-process SQLite lock.
let next = Promise.resolve();
export async function withMemoryLock<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  const previous = next;
  const { promise, resolve } = Promise.withResolvers<void>();
  next = promise;
  await previous;
  try {
    const lock = new DatabaseSync(path.join(dataDir, 'memory-lock.db'));
    try {
      lock.exec('PRAGMA busy_timeout=30000; BEGIN IMMEDIATE');
      return await work();
    } finally { lock.close(); }
  } finally { resolve(); }
}

export function workerMemoryTools(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition[] {
  const recall = createRecallTool((tokens, limit) => daemon.request('memory.conversations', { tokens, limit }));
  return [recall, readMemoryTool, updateMemoryTool].map(tool => ({
    ...tool, location: 'server', externalEffect: 'none',
    async execute(input, context) {
      if (tool === recall) {
        const query = input.query === undefined ? '' : input.query;
        const limit = resultCount(input.limit, recallLimits);
        if (typeof query !== 'string' || !daemonMethods['memory.conversations'].params.safeParse({ tokens: recallTokens(query), limit }).success) {
          return format(getI18n().toolResult.recall.invalidQuery, recallLimits);
        }
        input = { ...input, limit };
      }
      if (input.filename !== undefined && (typeof input.filename !== 'string' || !validMemoryFilename(input.filename.trim()))) {
        return getI18n().toolResult.memory.invalidFilename;
      }
      if (input.type !== undefined && (typeof input.type !== 'string' || !['project', 'reference', 'user', 'feedback'].includes(input.type))) {
        return getI18n().toolResult.memory.invalidMemoryType;
      }
      const host = currentRuntimeHost();
      if (!host) throw new Error('Missing memory host');
      const workspacePath = host.memoryProjectKey ? host.directories.workspaceDir : '';
      return withMemoryLock(host.directories.appDataDir, async () => {
        const root = path.join(host.directories.homeDir, '.abu');
        const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
        if (tool !== updateMemoryTool) {
          const paths: string[] = [];
          const result = await tool.execute({ ...input, workspace: undefined }, {
            ...context, workspacePath, stageMemoryTouch: file => paths.push(relative(file)),
          });
          if (paths.length) {
            await daemon.request('memory.touch', { paths });
            _resetScanCache();
          }
          return result;
        }
        const t = getI18n().toolResult.memory;
        let target: string | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
          const staged: Parameters<StageMemoryChange>[] = [];
          const result = await tool.execute({ ...input, workspace: undefined }, {
            ...context, workspacePath, stageMemoryChange: (...change) => staged.push(change),
          });
          if (!staged.length) return result;
          const changes = staged.map(([file, content, previous]) => {
            const sha256 = previous === null ? null : previous.sha256;
            if (sha256 === undefined) throw new Error('Missing memory digest');
            return { path: relative(file), content, sha256 };
          });
          if (input.action === 'edit' || input.action === 'delete') {
            target ??= changes[0].path;
            if (target !== changes[0].path) return format(t.errFilenameNotFound, { filename: String(input.filename) });
          }
          const { committed } = await daemon.request('memory.commit', { changes });
          // A parallel scan can cache the files as they were before the commit.
          _resetScanCache();
          if (committed) return result;
        }
        return format(t.memoryUpdateError, { error: t.memoryConflict });
      });
    },
  }));
}
