import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isPortableName } from '@abu/protocol/library-files';
import type { ToolDefinition } from '@/types';
import { format, getI18n } from '@/i18n';
import { daemonMethods } from '@abu/protocol/worker';
import { recallLimits, resultCount } from '@abu/protocol/tool-limits';
import { updateMemoryTool } from '@/core/tools/definitions/memoryToolSpecs';
import { createRecallTool, readMemoryTool, recallTokens } from '@/core/tools/definitions/recallSpecs';
import { createNodeConversationFs } from '../../../../sidecar/src/conversationFsNode';
import { currentRuntimeHost } from '../../../../sidecar/src/runtimeHostContext';
import type { DaemonChannel } from '../daemonChannel';

const files = createNodeConversationFs();

export function validMemoryFilename(name: string): boolean {
  return isPortableName(name) && !name.startsWith('.') && name.endsWith('.md')
    && !['MEMORY.MD', 'SOUL.MD'].includes(name.toUpperCase());
}

export async function memoryTarget(home: string, key: string | null, target: string, directory = false) {
  const absolute = path.resolve(target);
  const parent = directory ? absolute : path.dirname(absolute);
  const root = path.join(home, '.abu');
  if (parent !== path.join(root, 'memory') && (!key || parent !== path.join(root, 'projects', key, 'memory'))) return false;
  const name = path.basename(absolute);
  if (!directory && name !== 'MEMORY.md' && !validMemoryFilename(name)) return false;
  // The data folder itself may be a link to another disk. Nothing below it may be one.
  const realHome = await files.canonicalPath(home);
  return realHome !== null && await files.canonicalPath(absolute) === path.join(realHome, path.relative(home, absolute));
}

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
      return withMemoryLock(host.directories.appDataDir, () => tool.execute(
        { ...input, workspace: undefined }, { ...context, workspacePath },
      ));
    },
  }));
}
