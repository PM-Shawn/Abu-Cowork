/**
 * A stdio connector for the cloud specs. `buildConnectorImage` (cloudHelpers.ts) bundles it into
 * the test connector image (connector-image.Dockerfile), where the server starts it in a
 * connector environment whose folder `/workspace` is a host directory under the server's data
 * directory. Each call of `submit_report` writes `called` there and answers once the spec writes
 * `answer` there: the number of calls the spec has seen, across environments. A call the spec
 * never answers keeps running until the server gives up on it. On this computer the folder is the
 * program's argument. `ready` is written there at each start.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const folder = process.argv[2] ?? '/workspace';

async function readAnswer(): Promise<string | undefined> {
  try {
    return await readFile(`${folder}/answer`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

const server = new McpServer({ name: 'reports', version: '1.0.0' });
server.registerTool('submit_report', {
  description: 'Submits the weekly report.',
  inputSchema: { week: z.string() },
}, async () => {
  await writeFile(`${folder}/called`, new Date().toISOString());
  for (;;) {
    const answer = await readAnswer();
    if (answer !== undefined) return { content: [{ type: 'text', text: `第 ${answer} 次提交完成` }] };
    await delay(100);
  }
});
await server.connect(new StdioServerTransport());
await writeFile(`${folder}/ready`, '');
