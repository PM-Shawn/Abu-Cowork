import type { ToolDefinition } from '@/types';
import { createNodeBrowserHost, type NodeBrowserHost } from './nodeBrowserHost';
import { createNodeBrowserCatalog } from './nodeBrowserCatalog';

declare const __NODE_BROWSER_QUERY_WORKER_SOURCE__: string;

export async function createCloudBrowserTools(options: Parameters<typeof createNodeBrowserHost>[0]) {
  let started: Promise<NodeBrowserHost> | undefined;
  let active: NodeBrowserHost | undefined;
  const host = () => started ??= createNodeBrowserHost(options).then(created => {
    active = created;
    return created;
  });
  const catalog = await createNodeBrowserCatalog({
    ...options, queryWorkerSource: __NODE_BROWSER_QUERY_WORKER_SOURCE__,
    backend: {
      isConnected: () => !options.signal.aborted && active?.backend.isConnected() === true,
      getConnectionError: () => 'The task browser disconnected',
      send: async (...args) => (await host()).backend.send(...args),
    },
    authorize: async (...args) => (await host()).authorize(...args),
  });
  const verification: ToolDefinition = {
    name: 'abu-browser__request_user_verification',
    description: 'Pause this task so the person can sign in or complete a verification challenge on the current page.',
    inputSchema: { type: 'object', required: ['reason', 'site'], properties: {
      reason: { type: 'string', description: 'What the person needs to complete.', enum: ['login', 'verification'] },
      site: { type: 'string', description: 'The website currently open in the tab.' },
      tabId: { type: 'integer', description: 'The tab to hand to the person.' },
    } },
    location: 'server', externalEffect: 'none', isConcurrencySafe: false,
    execute: async (input, context) => (await host()).requestVerification(input, context),
  };
  return { tools: [...catalog.tools, verification], async close() {
    try { if (started) await (await started).close(); }
    finally { await catalog.close(); }
  } };
}
