import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StageMemoryChange } from '@/core/memdir/write';
import type { ToolDefinition } from '@/types';
import { format, getI18n } from '@/i18n';
import { daemonMethods } from '@abu/protocol/worker';
import { recallLimits, resultCount } from '@abu/protocol/tool-limits';
import { mayOpenPastConversations } from '@/core/permissions/imSenderTrust';
import { updateMemoryTool } from '@/core/tools/definitions/memoryToolSpecs';
import { cleanSnippet, renderSegments, searchPhrases } from '@/core/tools/definitions/recallConversations';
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
  const recall = createRecallTool(async (tokens, limit, listed) => {
    // The listed conversations can be among the first titles too, so as many more are asked for.
    const rows = await daemon.request('memory.conversations', { tokens, limit: Math.min(recallLimits.maxResults, limit + listed.size) });
    return rows.filter(row => !listed.has(row.id)).slice(0, limit);
  }, {
    mayOpen: mayOpenPastConversations,
    async read(id, offset) {
      const t = getI18n().toolResult.recall;
      const page = await daemon.request('memory.conversation.read', { id, offset });
      return page ? renderSegments({ ...page, id, title: page.title || t.untitled, offset }, t).text : format(t.convReadNotFound, { id });
    },
    async search(query, tokens, limit) {
      const hits = await daemon.request('memory.conversations.search', { phrases: searchPhrases(query, tokens), limit });
      return { hits: hits.map(hit => ({ ...hit, snippet: cleanSnippet(hit.snippet) })), failed: false };
    },
  });
  return [recall, readMemoryTool, updateMemoryTool].map(tool => ({
    ...tool, location: 'server', externalEffect: 'none',
    async execute(input, context) {
      if (tool === recall) {
        // A read takes no query.
        const reads = typeof input.conversation_id === 'string' && input.conversation_id.trim() !== '';
        const query = reads || input.query === undefined ? '' : input.query;
        const limit = resultCount(input.limit, recallLimits);
        if (typeof query !== 'string' || query.length > recallLimits.queryLength || !daemonMethods['memory.conversations'].params.safeParse({ tokens: recallTokens(query), limit }).success) {
          return format(getI18n().toolResult.recall.invalidQuery, recallLimits);
        }
        input = { ...input, query, limit };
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
        const action = input.action === 'edit' || input.action === 'delete' || input.action === 'clear' ? input.action : 'add';
        for (let attempt = 0; attempt < 3; attempt++) {
          const staged: Parameters<StageMemoryChange>[] = [];
          const result = await tool.execute({ ...input, workspace: undefined }, {
            ...context, workspacePath, stageMemoryChange: (...change) => staged.push(change),
          });
          if (!staged.length) return result;
          const changes = staged.map(([file, content, previous]) => {
            const path = relative(file);
            if (previous === null) {
              if (content === null) throw new Error('Missing memory confirmation');
              return { path, content, sha256: null };
            }
            const { sha256, identity } = previous;
            if (!sha256 || !identity) throw new Error('Missing memory confirmation');
            return { path, content, sha256, identity };
          });
          const { committed } = await daemon.request('memory.commit', { changes, action });
          // A parallel scan can cache the files as they were before the commit.
          _resetScanCache();
          if (committed) return result;
          if (action !== 'add') break;
        }
        return format(t.memoryUpdateError, { error: t.memoryConflict });
      });
    },
  }));
}
